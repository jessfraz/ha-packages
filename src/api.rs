use crate::{
    installation::{Installation, InstallationReport, IntegrationPresence, valid_presence},
    models::*,
    shipping_api::{
        ShippingApi,
        error::Rejection,
        types::{ProviderId, Registration, Tracker},
    },
    store::{Store, validate_admission, validate_create, validate_update},
};
use anyhow::{Context as _, Result, anyhow};
use dropshot::ClientErrorStatusCode as StatusCode;
use dropshot::{
    ApiDescription, Body, ConfigDropshot, HttpError, HttpResponseCreated, HttpResponseHeaders,
    HttpResponseOk, HttpResponseUpdatedNoContent, HttpServer, HttpServerStarter, PaginationParams,
    Path, Query, RequestContext, ResultsPage, TypedBody, WhichPage, endpoint,
};
use http::{HeaderValue, Response};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
};
use subtle::ConstantTimeEq;
use uuid::Uuid;

#[derive(Clone)]
pub struct Context {
    pub store: Store,
    pub(crate) pickups: Arc<crate::pickup::service::Manager>,
    amazon: Option<Arc<crate::amazon::AmazonClient>>,
    amazon_management: Arc<tokio::sync::Mutex<()>>,
    owner_digest: [u8; 32],
    integration_digest: Option<[u8; 32]>,
    ingress_peer: Option<IpAddr>,
    providers: Vec<Arc<dyn ShippingApi>>,
    installation: Arc<Installation>,
}

impl Context {
    pub fn new(
        store: Store,
        owner: &str,
        ingress_peer: Option<IpAddr>,
        provider: Option<Arc<dyn ShippingApi>>,
    ) -> Self {
        let pickups = Arc::new(crate::pickup::service::Manager::unconfigured(&store));
        Self {
            store,
            pickups,
            amazon: None,
            amazon_management: Arc::new(tokio::sync::Mutex::new(())),
            owner_digest: Sha256::digest(owner).into(),
            integration_digest: None,
            ingress_peer,
            providers: provider.into_iter().collect(),
            installation: Arc::new(Installation::new(false)),
        }
    }

    pub fn with_pickups(mut self, pickups: Arc<crate::pickup::service::Manager>) -> Self {
        self.pickups = pickups;
        self
    }

    pub fn with_provider(mut self, provider: Arc<dyn ShippingApi>) -> Self {
        if let Some(existing) = self
            .providers
            .iter_mut()
            .find(|existing| existing.id() == provider.id())
        {
            *existing = provider;
        } else {
            self.providers.push(provider);
        }
        self
    }

    pub fn with_amazon(mut self, client: Arc<crate::amazon::AmazonClient>) -> Self {
        self.amazon = Some(client.clone());
        self.with_provider(client)
    }

    pub fn providers(&self) -> &[Arc<dyn ShippingApi>] {
        &self.providers
    }

    fn provider(&self, id: ProviderId) -> Option<Arc<dyn ShippingApi>> {
        self.providers
            .iter()
            .find(|provider| provider.id() == id)
            .cloned()
    }

    async fn verify_tracking(
        &self,
        claim: &crate::admission::TrackingClaim,
        tracking: &InputTracking,
        log: &slog::Logger,
        request_id: &str,
    ) -> Result<Tracker, HttpError> {
        if tracking.carrier.is_none()
            && let Some(route) =
                crate::admission::resume_tracking(&self.store, &tracking.number).await?
        {
            let provider = self
                .provider(route.provider)
                .ok_or_else(|| crate::admission::missing_provider(route.provider))?;
            let tracking = InputTracking {
                carrier: route.carrier,
                ..tracking.clone()
            };
            return crate::admission::verify(
                &self.store,
                claim,
                Some(provider),
                &tracking,
                log,
                request_id,
            )
            .await;
        }
        let result = crate::admission::verify(
            &self.store,
            claim,
            self.provider(ProviderId::for_carrier(tracking.carrier)),
            tracking,
            log,
            request_id,
        )
        .await;
        match result {
            Err(error)
                if tracking.carrier.is_none()
                    && ((error.status_code == http::StatusCode::BAD_REQUEST
                        && error.error_code.as_deref()
                            == Some(Rejection::NoCarrierForCode.error_code()))
                        || error.error_code.as_deref()
                            == Some("tracking_provider_unconfigured")) =>
            {
                // Discovery is read-only. Every configured adapter participates;
                // only a unique match can proceed to durable registration under
                // the original number/source claims and request identity.
                let mut matched = None;
                for provider in self
                    .providers
                    .iter()
                    .filter(|provider| provider.id() != ProviderId::EasyPost)
                {
                    let provider = provider.for_request(request_id, None);
                    let Some(carrier) = provider
                        .detect_carrier(tracking)
                        .await
                        .map_err(|error| crate::admission::provider_failure(&error))?
                    else {
                        continue;
                    };
                    let rejection = if !provider.supports_carrier(carrier) {
                        Some(crate::shipping_api::error::ErrorKind::InvalidResponse)
                    } else if matched.is_some() {
                        Some(crate::shipping_api::error::ErrorKind::Rejected(
                            Rejection::MultipleCarriersForCode,
                        ))
                    } else {
                        None
                    };
                    if let Some(kind) = rejection {
                        return Err(crate::admission::provider_failure(
                            &crate::shipping_api::error::Error::new(provider.id(), kind),
                        ));
                    }
                    matched = Some((provider, carrier));
                }
                let Some((provider, carrier)) = matched else {
                    return Err(error);
                };
                let tracking = InputTracking {
                    carrier: Some(carrier),
                    ..tracking.clone()
                };
                crate::admission::verify(
                    &self.store,
                    claim,
                    Some(provider),
                    &tracking,
                    log,
                    request_id,
                )
                .await
            }
            result => result,
        }
    }

    pub fn with_integration(mut self, token: &str) -> Self {
        self.integration_digest = Some(Sha256::digest(token).into());
        self.installation = Arc::new(Installation::new(true));
        self
    }

    pub fn for_ingress(mut self, peer: IpAddr) -> Self {
        self.ingress_peer = Some(peer);
        self
    }
}

struct Principal {
    actor: String,
    owner: bool,
    integration: bool,
}

fn client_error(status: StatusCode, message: &str) -> HttpError {
    HttpError::for_client_error(None, status, message.into())
}

fn header<'a>(request: &'a RequestContext<Arc<Context>>, name: &str) -> Option<&'a str> {
    request
        .request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
}

fn ingress_access(request: &RequestContext<Arc<Context>>) -> Result<(), HttpError> {
    if let Some(peer) = request.context().ingress_peer
        && request.request.remote_addr().ip() != peer
    {
        return Err(client_error(
            StatusCode::FORBIDDEN,
            "Ingress accepts only the configured Supervisor peer",
        ));
    }
    Ok(())
}

async fn authenticate(
    request: &RequestContext<Arc<Context>>,
    human_only: bool,
) -> Result<Principal, HttpError> {
    let context = request.context();
    let principal = if context.ingress_peer.is_some() {
        ingress_access(request)?;
        if request.request.method() != http::Method::GET
            && header(request, "x-packages-request") != Some("1")
        {
            return Err(client_error(
                StatusCode::FORBIDDEN,
                "missing browser request header",
            ));
        }
        let user = header(request, "x-remote-user-id")
            .filter(|value| {
                !value.is_empty() && value.len() <= 200 && !value.chars().any(char::is_control)
            })
            .ok_or_else(|| client_error(StatusCode::UNAUTHORIZED, "missing Home Assistant user"))?;
        Principal {
            actor: format!("ha:{user}"),
            owner: context.installation.is_admin(user).await,
            integration: false,
        }
    } else {
        let token = header(request, "authorization")
            .and_then(|value| value.strip_prefix("Bearer "))
            .ok_or_else(|| {
                client_error(StatusCode::UNAUTHORIZED, "Bearer authentication required")
            })?;
        let digest: [u8; 32] = Sha256::digest(token).into();
        if bool::from(digest.ct_eq(&context.owner_digest)) {
            let actor = header(request, "x-packages-actor").unwrap_or("owner");
            if actor.len() > 200 || actor.is_empty() || actor.chars().any(char::is_control) {
                return Err(client_error(
                    StatusCode::BAD_REQUEST,
                    "invalid actor header",
                ));
            }
            Principal {
                actor: actor.to_string(),
                owner: true,
                integration: false,
            }
        } else if context
            .integration_digest
            .as_ref()
            .is_some_and(|expected| bool::from(digest.ct_eq(expected)))
        {
            let actor = header(request, "x-packages-actor");
            if request.request.method() != http::Method::GET
                && !actor.is_some_and(|value| {
                    value.starts_with("ha:")
                        && value.len() > 3
                        && value.len() <= 200
                        && !value.chars().any(char::is_control)
                })
            {
                return Err(client_error(
                    StatusCode::FORBIDDEN,
                    "integration writes require a Home Assistant actor",
                ));
            }
            Principal {
                actor: actor.unwrap_or("ha:integration").into(),
                owner: false,
                integration: true,
            }
        } else if let Some(id) = context.store.agent_identity(&digest).await? {
            Principal {
                actor: format!("agent:{id}"),
                owner: false,
                integration: false,
            }
        } else {
            return Err(client_error(StatusCode::UNAUTHORIZED, "invalid credential"));
        }
    };
    if human_only && !principal.owner && !principal.integration {
        return Err(client_error(
            StatusCode::FORBIDDEN,
            "owner credential required for manual corrections and archive",
        ));
    }
    Ok(principal)
}

pub(crate) async fn pickup_status_authorize(
    request: &RequestContext<Arc<Context>>,
) -> Result<(), HttpError> {
    let principal = authenticate(request, false).await?;
    if !principal.owner && !principal.integration {
        return Err(HttpError::for_client_error(
            None,
            dropshot::ClientErrorStatusCode::FORBIDDEN,
            "Pickup status requires a human or Home Assistant credential".into(),
        ));
    }
    Ok(())
}

pub(crate) async fn pickup_authorize(
    request: &RequestContext<Arc<Context>>,
) -> Result<String, HttpError> {
    let principal = authenticate(request, true).await?;
    let adapter_admin = if principal.integration {
        if let Some(user) = principal.actor.strip_prefix("ha:") {
            request.context().installation.is_admin(user).await
        } else {
            false
        }
    } else {
        false
    };
    if !principal.owner && !adapter_admin {
        return Err(client_error(
            StatusCode::FORBIDDEN,
            "Pickup details and physical actions require an owner or Home Assistant administrator",
        ));
    }
    Ok(principal.actor)
}

pub(crate) async fn pickup_prepare_watches(
    request: &RequestContext<Arc<Context>>,
    input: &crate::pickup::models::ScheduleRequest,
) -> Result<(), HttpError> {
    use crate::pickup::{
        Error, ErrorCode,
        models::{PickupCarrier, normalize_tracking},
    };
    let principal = authenticate(request, true).await?;
    let tracking = input
        .tracking
        .iter()
        .map(|number| normalize_tracking(number))
        .collect::<crate::pickup::Result<Vec<_>>>()?;
    if tracking.len() > 100 {
        return Err(Error::new(ErrorCode::InvalidInput).into());
    }
    let mut watched = request.context().pickups.watched(&tracking).await?;
    let declared = input.carrier.or_else(|| input.service.map(|s| s.carrier()));
    for number in &tracking {
        if let Some((_, carrier, ready)) = watched.iter().find(|(value, _, _)| value == number) {
            if !ready {
                return Err(Error::new(ErrorCode::WatchNotReady).into());
            }
            let carrier = PickupCarrier::from_tracking(*carrier)
                .ok_or_else(|| Error::new(ErrorCode::Unsupported))?;
            if declared.is_some_and(|expected| expected != carrier) {
                return Err(Error::new(ErrorCode::Conflict).into());
            }
        }
    }
    for number in tracking {
        if watched.iter().any(|(value, _, _)| value == &number) {
            continue;
        }
        let carrier = declared.map(|carrier| match carrier {
            PickupCarrier::Usps => crate::carrier::Carrier::Usps,
            PickupCarrier::Ups => crate::carrier::Carrier::Ups,
            PickupCarrier::FedEx => crate::carrier::Carrier::FedExDefault,
        });
        let digest = Sha256::digest(number.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let key = format!("pickup-watch:{digest}");
        let input = CreateShipment {
            title: "Outbound package".into(),
            direction: Direction::Outbound,
            merchant: None,
            order_reference: None,
            signature_required: None,
            tracking: InputTracking {
                carrier,
                number: number.clone(),
                recipient_url: None,
            },
            source: None,
        };
        let saved = save_package(request, &principal, &key, input).await;
        match saved {
            Ok(saved) => {
                if saved.sync.registration_state != RegistrationState::Registered
                    || saved.archived
                    || PickupCarrier::from_tracking(saved.tracking.carrier).is_none()
                {
                    return Err(Error::new(ErrorCode::WatchNotReady).into());
                }
                watched.push((number, saved.tracking.carrier, true));
            }
            Err(error) => {
                // Another actor may have completed the same ordinary admission.
                // Reuse only its durable, verified record; never assume success.
                let matches = request
                    .context()
                    .pickups
                    .watched(std::slice::from_ref(&number))
                    .await?;
                if matches.len() != 1
                    || !matches[0].2
                    || declared.is_some_and(|expected| {
                        PickupCarrier::from_tracking(matches[0].1) != Some(expected)
                    })
                {
                    return Err(error);
                }
                watched.extend(matches);
            }
        }
    }
    Ok(())
}

fn revision(request: &RequestContext<Arc<Context>>) -> Result<i64, HttpError> {
    let value = header(request, "if-match").ok_or_else(|| {
        client_error(
            StatusCode::PRECONDITION_REQUIRED,
            "If-Match is required; use the ETag from the current shipment",
        )
    })?;
    let value = value
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|value| *value > 0)
        .ok_or_else(|| {
            client_error(
                StatusCode::BAD_REQUEST,
                "If-Match must be a single quoted revision",
            )
        })?;
    Ok(value)
}

#[derive(Serialize, JsonSchema)]
struct VersionHeaders {
    etag: String,
}

#[derive(Serialize, JsonSchema)]
struct PrivateHeaders {
    #[serde(rename = "cache-control")]
    cache_control: String,
}

fn private_headers() -> PrivateHeaders {
    PrivateHeaders {
        cache_control: "no-store".into(),
    }
}

type ShipmentResponse = HttpResponseHeaders<HttpResponseOk<Shipment>, VersionHeaders>;
fn shipment_response(shipment: Shipment) -> ShipmentResponse {
    let headers = VersionHeaders {
        etag: format!("\"{}\"", shipment.revision),
    };
    let mut response = HttpResponseHeaders::new(HttpResponseOk(shipment), headers);
    response.headers_mut().insert(
        http::header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    response
}

#[derive(Deserialize, JsonSchema)]
struct ShipmentPath {
    id: Uuid,
}

#[derive(Deserialize, JsonSchema)]
struct PackageReference {
    reference: String,
    carrier: Option<String>,
}

/// Resolve a tracking number or an advanced UUID, including archived packages.
#[endpoint {method=GET,path="/v1/package-reference",tags=["packages"]}]
async fn package_resolve(
    request: RequestContext<Arc<Context>>,
    query: Query<PackageReference>,
) -> Result<ShipmentResponse, HttpError> {
    authenticate(&request, false).await?;
    let query = query.into_inner();
    Ok(shipment_response(
        request
            .context()
            .store
            .resolve_reference(&query.reference, query.carrier.as_deref())
            .await?,
    ))
}

#[derive(Deserialize, Serialize, JsonSchema)]
struct ShipmentCursor {
    after: Uuid,
    #[serde(default)]
    sort_key: Option<i64>,
    filters: Filters,
}

/// List local shipment records using stable keyset pagination.
#[endpoint {method=GET,path="/v1/packages",tags=["packages"]}]
async fn packages_list(
    request: RequestContext<Arc<Context>>,
    query: Query<PaginationParams<Filters, ShipmentCursor>>,
) -> Result<HttpResponseOk<ResultsPage<Shipment>>, HttpError> {
    authenticate(&request, false).await?;
    let params = query.into_inner();
    let limit = request.page_limit(&params)?.get().min(200);
    let (filters, after) = match &params.page {
        WhichPage::First(filters) => (filters.clone(), None),
        WhichPage::Next(cursor) => (
            cursor.filters.clone(),
            Some(ShipmentPosition {
                id: cursor.after,
                sort_key: cursor.sort_key,
            }),
        ),
    };
    let mut items = request
        .context()
        .store
        .list(&filters, after, limit + 1)
        .await?;
    let more = items.len() > limit as usize;
    items.truncate(limit as usize);
    let mut page = ResultsPage::new(items, &filters, |item, filters| ShipmentCursor {
        after: item.position.id,
        sort_key: item.position.sort_key,
        filters: filters.clone(),
    })?;
    if !more {
        page.next_page = None;
    }
    Ok(HttpResponseOk(ResultsPage {
        items: page.items.into_iter().map(|entry| entry.shipment).collect(),
        next_page: page.next_page,
    }))
}

/// List canonical carriers. Omit the input carrier to request provider detection.
#[endpoint {method=GET,path="/v1/carriers",tags=["packages"]}]
async fn carriers_list(
    request: RequestContext<Arc<Context>>,
) -> Result<HttpResponseOk<Vec<crate::carrier::Carrier>>, HttpError> {
    authenticate(&request, false).await?;
    Ok(HttpResponseOk(crate::carrier::Carrier::ALL.to_vec()))
}

async fn save_package(
    request: &RequestContext<Arc<Context>>,
    principal: &Principal,
    key: &str,
    mut input: CreateShipment,
) -> Result<Shipment, HttpError> {
    validate_create(&mut input, key)
        .map_err(|error| log_validation_error(request, error, "create"))?;
    validate_admission(&input.tracking)
        .map_err(|error| log_validation_error(request, error, "create"))?;
    let store = &request.context().store;
    let shipment = if let Some(saved) = store.replay_create(&input, &principal.actor, key).await? {
        saved
    } else {
        let bound_tracking = crate::admission::bind_request(
            store,
            &principal.actor,
            &format!("create:{key}"),
            &input,
        )
        .await?;
        if let Some(saved) = store
            .preflight_create(&input, &principal.actor, key)
            .await?
        {
            saved
        } else {
            let tracking_claim =
                crate::admission::claim_tracking(store, &input.tracking.number).await?;
            let result = async {
                // A competing admission may have committed after the first check.
                if let Some(saved) = store
                    .preflight_create(&input, &principal.actor, key)
                    .await?
                {
                    return Ok(saved);
                }
                crate::admission::check_competing_spelling(store, &bound_tracking).await?;
                let source_claim = crate::admission::claim_source(
                    store,
                    input.source.as_ref(),
                    &principal.actor,
                    key,
                )
                .await?;
                let result = async {
                    let verified = request
                        .context()
                        .verify_tracking(
                            &tracking_claim,
                            &bound_tracking,
                            &request.log,
                            &request.request_id,
                        )
                        .await?;
                    crate::admission::renew_tracking(store, &tracking_claim).await?;
                    store
                        .create(input, &principal.actor, key, Some(&verified))
                        .await
                        .map_err(HttpError::from)
                }
                .await;
                crate::admission::release_source(store, source_claim).await?;
                result
            }
            .await;
            crate::admission::release_tracking(store, tracking_claim).await?;
            result?
        }
    };
    Ok(shipment)
}

/// Resolve and verify tracking before saving a shipment. Uncertain provider
/// attempts remain durable so retries can recover without duplicate trackers.
#[endpoint {method=POST,path="/v1/packages",tags=["packages"]}]
async fn packages_create(
    request: RequestContext<Arc<Context>>,
    body: TypedBody<CreateShipment>,
) -> Result<HttpResponseHeaders<HttpResponseCreated<Shipment>, VersionHeaders>, HttpError> {
    let principal = authenticate(&request, false).await?;
    let key = header(&request, "idempotency-key")
        .ok_or_else(|| client_error(StatusCode::BAD_REQUEST, "Idempotency-Key is required"))?;
    let shipment = save_package(&request, &principal, key, body.into_inner()).await?;
    slog::info!(request.log, "tracking_registration";
        "request_id" => request.request_id.clone(), "shipment_id" => shipment.id.to_string(),
        "operation" => "create", "outcome" => "saved");
    let headers = VersionHeaders {
        etag: format!("\"{}\"", shipment.revision),
    };
    Ok(HttpResponseHeaders::new(
        HttpResponseCreated(shipment),
        headers,
    ))
}

#[endpoint {method=GET,path="/v1/packages/{id}",tags=["packages"]}]
async fn shipment_get(
    request: RequestContext<Arc<Context>>,
    path: Path<ShipmentPath>,
) -> Result<ShipmentResponse, HttpError> {
    authenticate(&request, false).await?;
    Ok(shipment_response(
        request.context().store.get(path.into_inner().id).await?,
    ))
}

#[endpoint {method=PATCH,path="/v1/packages/{id}",tags=["packages"]}]
async fn shipment_update(
    request: RequestContext<Arc<Context>>,
    path: Path<ShipmentPath>,
    body: TypedBody<UpdateShipment>,
) -> Result<ShipmentResponse, HttpError> {
    let principal = authenticate(&request, false).await?;
    let id = path.into_inner().id;
    let expected_revision = revision(&request)?;
    let mut input = body.into_inner();
    validate_update(&mut input).map_err(|error| log_validation_error(&request, error, "update"))?;
    let store = &request.context().store;
    let adopt_better_trucks = input.adopt_existing_aftership == Some(true);
    let tracking_to_verify = if adopt_better_trucks || input.tracking.value.is_some() {
        let current = store.get(id).await?;
        if current.revision != expected_revision {
            return Err(crate::error::Error::Precondition.into());
        }
        if adopt_better_trucks {
            if input.tracking.value.is_some()
                || current.tracking.carrier != crate::carrier::Carrier::BetterTrucks
                || current.sync.provider != ProviderId::EasyPost
            {
                return Err(crate::error::Error::Invalid(
                    "Adopting an existing AfterShip tracker requires an EasyPost Better Trucks package and no tracking edit.".into(),
                ).into());
            }
            Some(InputTracking {
                number: current.tracking.number,
                carrier: Some(current.tracking.carrier),
                recipient_url: current.tracking.recipient_url,
            })
        } else {
            let tracking = input
                .tracking
                .value
                .as_ref()
                .and_then(Option::as_ref)
                .ok_or(crate::error::Error::TrackingRequired)?;
            let same_label = tracking.number == current.tracking.number
                || (crate::store::uppercase_label(tracking.carrier)
                    && tracking
                        .number
                        .eq_ignore_ascii_case(&current.tracking.number));
            let changed = !same_label
                || tracking.carrier != Some(current.tracking.carrier)
                || tracking.recipient_url != current.tracking.recipient_url
                || (tracking.carrier == Some(crate::carrier::Carrier::SfExpress)
                    && current.sync.provider == ProviderId::EasyPost);
            if changed {
                Some(tracking.clone())
            } else {
                // A form resubmits the carrier that auto-detection resolved.
                // Keep its already verified wire spelling even if explicit
                // admission for this carrier would format it differently.
                input.tracking = Patch::default();
                None
            }
        }
    } else {
        None
    };
    let claim = if let Some(tracking) = &tracking_to_verify {
        validate_admission(tracking)
            .map_err(|error| log_validation_error(&request, error, "update"))?;
        store
            .preflight_update(id, expected_revision, tracking)
            .await?;
        Some(crate::admission::claim_tracking(store, &tracking.number).await?)
    } else {
        None
    };
    let result = async {
        let verified = if let Some((claim, tracking)) = claim.as_ref().zip(tracking_to_verify.as_ref()) {
            store
                .preflight_update(id, expected_revision, tracking)
                .await?;
            let context = request.context();
            if adopt_better_trucks {
                // A legacy resave moves an existing label, not a new parcel.
                // A missing or ambiguous AfterShip match must not create a tracker.
                let provider = context
                    .provider(ProviderId::AfterShip)
                    .ok_or_else(|| crate::admission::missing_provider(ProviderId::AfterShip))?
                    .for_request(&request.request_id, Some(&id.to_string()));
                Some(
                    provider
                        .reconcile_registration(&Registration {
                            tracking_number: tracking.number.clone(),
                            carrier: tracking.carrier,
                            recipient_url: tracking.recipient_url.clone(),
                            started_at: time::OffsetDateTime::now_utc().unix_timestamp(),
                        })
                        .await
                        .map_err(|error| crate::admission::provider_failure(&error))?
                        .ok_or_else(|| {
                            crate::error::Error::Conflict(
                                "No existing AfterShip tracker matches this Better Trucks package. The EasyPost tracker was kept.".into(),
                            )
                        })?,
                )
            } else {
                Some(
                    context
                        .verify_tracking(claim, tracking, &request.log, &request.request_id)
                        .await?,
                )
            }
        } else {
            None
        };
        if let Some(claim) = &claim {
            crate::admission::renew_tracking(store, claim).await?;
        }
        store
            .update(
                id,
                expected_revision,
                input,
                &principal.actor,
                verified.as_ref(),
            )
            .await
            .map_err(HttpError::from)
    }
    .await;
    if let Some(claim) = claim {
        crate::admission::release_tracking(store, claim).await?;
    }
    let shipment = result?;
    slog::info!(request.log, "tracking_registration";
        "request_id" => request.request_id.clone(), "shipment_id" => shipment.id.to_string(),
        "operation" => "update", "outcome" => "saved");
    Ok(shipment_response(shipment))
}

fn log_validation_error(
    request: &RequestContext<Arc<Context>>,
    error: crate::error::Error,
    operation: &'static str,
) -> HttpError {
    let error: HttpError = error.into();
    slog::warn!(request.log, "tracking_verification";
        "request_id" => request.request_id.clone(), "operation" => operation,
        "outcome" => "rejected", "error_code" => error.error_code.clone());
    error
}

#[endpoint {method=POST,path="/v1/packages/{id}/sources",tags=["packages"]}]
async fn shipment_source(
    request: RequestContext<Arc<Context>>,
    path: Path<ShipmentPath>,
    body: TypedBody<Source>,
) -> Result<ShipmentResponse, HttpError> {
    let principal = authenticate(&request, false).await?;
    Ok(shipment_response(
        request
            .context()
            .store
            .add_source(
                path.into_inner().id,
                revision(&request)?,
                body.into_inner(),
                &principal.actor,
            )
            .await?,
    ))
}

#[endpoint {method=PUT,path="/v1/packages/{id}/status-override",tags=["packages"]}]
async fn override_set(
    request: RequestContext<Arc<Context>>,
    path: Path<ShipmentPath>,
    body: TypedBody<SetOverride>,
) -> Result<ShipmentResponse, HttpError> {
    let principal = authenticate(&request, true).await?;
    Ok(shipment_response(
        request
            .context()
            .store
            .set_override(
                path.into_inner().id,
                revision(&request)?,
                Some(body.into_inner()),
                &principal.actor,
            )
            .await?,
    ))
}

#[endpoint {method=DELETE,path="/v1/packages/{id}/status-override",tags=["packages"]}]
async fn override_clear(
    request: RequestContext<Arc<Context>>,
    path: Path<ShipmentPath>,
) -> Result<ShipmentResponse, HttpError> {
    let principal = authenticate(&request, true).await?;
    Ok(shipment_response(
        request
            .context()
            .store
            .set_override(
                path.into_inner().id,
                revision(&request)?,
                None,
                &principal.actor,
            )
            .await?,
    ))
}

#[endpoint {method=PUT,path="/v1/packages/{id}/archive",tags=["packages"]}]
async fn shipment_archive(
    request: RequestContext<Arc<Context>>,
    path: Path<ShipmentPath>,
) -> Result<ShipmentResponse, HttpError> {
    let principal = authenticate(&request, true).await?;
    Ok(shipment_response(
        request
            .context()
            .store
            .archive(
                path.into_inner().id,
                revision(&request)?,
                true,
                &principal.actor,
            )
            .await?,
    ))
}

#[endpoint {method=DELETE,path="/v1/packages/{id}/archive",tags=["packages"]}]
async fn shipment_restore(
    request: RequestContext<Arc<Context>>,
    path: Path<ShipmentPath>,
) -> Result<ShipmentResponse, HttpError> {
    let principal = authenticate(&request, true).await?;
    Ok(shipment_response(
        request
            .context()
            .store
            .archive(
                path.into_inner().id,
                revision(&request)?,
                false,
                &principal.actor,
            )
            .await?,
    ))
}

#[endpoint {method=POST,path="/v1/packages/{id}/refresh",tags=["packages"]}]
async fn shipment_refresh(
    request: RequestContext<Arc<Context>>,
    path: Path<ShipmentPath>,
) -> Result<ShipmentResponse, HttpError> {
    let principal = authenticate(&request, false).await?;
    Ok(shipment_response(
        request
            .context()
            .store
            .refresh(path.into_inner().id, revision(&request)?, &principal.actor)
            .await?,
    ))
}

#[derive(Clone, Default, Deserialize, Serialize, JsonSchema)]
struct EventFilters {}
#[derive(Deserialize, Serialize, JsonSchema)]
struct EventCursor {
    shipment_id: Uuid,
    after: i64,
}

#[endpoint {method=GET,path="/v1/packages/{id}/events",tags=["packages"]}]
async fn shipment_events(
    request: RequestContext<Arc<Context>>,
    path: Path<ShipmentPath>,
    query: Query<PaginationParams<EventFilters, EventCursor>>,
) -> Result<HttpResponseOk<ResultsPage<Event>>, HttpError> {
    authenticate(&request, false).await?;
    let params = query.into_inner();
    let limit = request.page_limit(&params)?.get().min(200);
    let id = path.into_inner().id;
    let after = match params.page {
        WhichPage::First(_) => 0,
        WhichPage::Next(cursor) => {
            if cursor.shipment_id != id {
                return Err(client_error(
                    StatusCode::BAD_REQUEST,
                    "event cursor belongs to another shipment",
                ));
            }
            cursor.after
        }
    };
    let mut events = request.context().store.events(id, after, limit + 1).await?;
    let more = events.len() > limit as usize;
    events.truncate(limit as usize);
    let mut page = ResultsPage::new(events, &id, |event, id| EventCursor {
        shipment_id: *id,
        after: event.id,
    })?;
    if !more {
        page.next_page = None;
    }
    Ok(HttpResponseOk(page))
}

#[derive(Deserialize, Serialize, JsonSchema)]
struct EstimateFilter {}
#[derive(Deserialize, Serialize, JsonSchema)]
struct EstimateCursor {
    after: Uuid,
    sort_key: i64,
}
/// Inbound carrier estimates and verified delivery history for native calendars.
#[endpoint {method=GET,path="/v1/delivery-estimates",tags=["system"]}]
async fn delivery_estimates(
    request: RequestContext<Arc<Context>>,
    query: Query<PaginationParams<EstimateFilter, EstimateCursor>>,
) -> Result<
    HttpResponseHeaders<HttpResponseOk<ResultsPage<DeliveryEstimate>>, PrivateHeaders>,
    HttpError,
> {
    authenticate(&request, false).await?;
    let params = query.into_inner();
    let limit = request.page_limit(&params)?.get().min(200);
    let after = match params.page {
        WhichPage::First(_) => None,
        WhichPage::Next(cursor) => Some(DeliveryEstimatePosition {
            id: cursor.after,
            sort_key: cursor.sort_key,
        }),
    };
    let mut entries = request
        .context()
        .store
        .delivery_estimates(after, limit + 1)
        .await?;
    let more = entries.len() > limit as usize;
    entries.truncate(limit as usize);
    let mut page = ResultsPage::new(entries, &EstimateFilter {}, |entry, _| EstimateCursor {
        after: entry.position.id,
        sort_key: entry.position.sort_key,
    })?;
    if !more {
        page.next_page = None;
    }
    let page = ResultsPage {
        items: page.items.into_iter().map(|entry| entry.estimate).collect(),
        next_page: page.next_page,
    };
    Ok(HttpResponseHeaders::new(
        HttpResponseOk(page),
        private_headers(),
    ))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct StateEventQuery {
    after: Option<i64>,
    limit: Option<u32>,
}
/// Consume persisted state transitions. Omit after on first setup to start at
/// the current tail; subsequent requests use the returned next_after cursor.
#[endpoint {method=GET,path="/v1/events",tags=["system"]}]
async fn state_events(
    request: RequestContext<Arc<Context>>,
    query: Query<StateEventQuery>,
) -> Result<HttpResponseHeaders<HttpResponseOk<StateEventPage>, PrivateHeaders>, HttpError> {
    authenticate(&request, false).await?;
    let query = query.into_inner();
    let page = request
        .context()
        .store
        .state_events(query.after, query.limit.unwrap_or(100))
        .await?;
    Ok(HttpResponseHeaders::new(
        HttpResponseOk(page),
        private_headers(),
    ))
}

#[endpoint {method=GET,path="/v1/summary",tags=["system"]}]
async fn summary(
    request: RequestContext<Arc<Context>>,
    query: Query<SummaryFilter>,
) -> Result<HttpResponseOk<Summary>, HttpError> {
    authenticate(&request, false).await?;
    let query = query.into_inner();
    let window = crate::delivery::DeliveryWindow::from_bounds(
        query.delivered_after,
        query.delivered_before,
    )?;
    Ok(HttpResponseOk(
        request
            .context()
            .store
            .summary_in_day(query.direction, window, query.delivered_on.as_deref())
            .await?,
    ))
}

#[derive(Deserialize, JsonSchema)]
struct SummaryFilter {
    direction: Option<Direction>,
    delivered_after: Option<i64>,
    delivered_before: Option<i64>,
    delivered_on: Option<String>,
}

#[endpoint {method=GET,path="/v1/system",tags=["system"]}]
async fn system(
    request: RequestContext<Arc<Context>>,
) -> Result<HttpResponseOk<System>, HttpError> {
    let principal = authenticate(&request, false).await?;
    let mut system = request
        .context()
        .store
        .system(!request.context().providers.is_empty())
        .await?;
    system.credential_role = if principal.owner {
        "owner"
    } else if principal.integration {
        "integration"
    } else if request.context().ingress_peer.is_some() {
        "user"
    } else {
        "agent"
    }
    .into();
    system.amazon = if let Some(amazon) = &request.context().amazon {
        amazon.status().await
    } else {
        Default::default()
    };
    system.amazon_discovery = Some(
        crate::amazon_sync::AmazonDiscoveryWorker::health(&request.context().store, &system.amazon)
            .await?,
    );
    system.enabled_providers = request
        .context()
        .providers
        .iter()
        .filter(|provider| {
            provider.id() != ProviderId::AmazonAccount
                || system.amazon.state != crate::amazon::AmazonState::Disconnected
        })
        .map(|provider| provider.id())
        .collect();
    system.provider_enabled = !system.enabled_providers.is_empty();
    system.delivery_day = request.context().installation.delivery_day().await;
    Ok(HttpResponseOk(system))
}

fn amazon_client(
    request: &RequestContext<Arc<Context>>,
) -> Result<&Arc<crate::amazon::AmazonClient>, HttpError> {
    request.context().amazon.as_ref().ok_or_else(|| {
        HttpError::for_unavail(
            Some("amazon_unavailable".into()),
            "Amazon account access is unavailable".into(),
        )
    })
}

fn amazon_error(error: crate::shipping_api::error::Error) -> HttpError {
    use crate::shipping_api::error::ErrorKind;
    let code = Some(error.error_code().into());
    let message = error.to_string();
    let mut response = match &error.kind {
        ErrorKind::AuthenticationRequired | ErrorKind::Rejected(_) | ErrorKind::InvalidResponse => {
            HttpError::for_client_error(code, StatusCode::BAD_REQUEST, message)
        }
        ErrorKind::Http { status: 429, .. } | ErrorKind::Throttled { .. } => {
            HttpError::for_client_error(code, StatusCode::TOO_MANY_REQUESTS, message)
        }
        _ => {
            let mut result = HttpError::for_unavail(code, message.clone());
            result.external_message = message;
            result
        }
    };
    if let Some(seconds) = error.retry_after() {
        let mut headers = http::HeaderMap::new();
        if let Ok(value) = HeaderValue::from_str(&seconds.max(1).to_string()) {
            headers.insert(http::header::RETRY_AFTER, value);
        }
        response.headers = Some(Box::new(headers));
    }
    response
}

fn amazon_connection_error(
    request: &RequestContext<Arc<Context>>,
    error: crate::amazon::connection::ConnectionError,
    elapsed: std::time::Duration,
) -> HttpError {
    use crate::amazon::connection::ConnectionReason;
    use dropshot::ErrorStatusCode;
    error.log(
        &request
            .log
            .new(slog::o!("request_id" => request.request_id.clone())),
        elapsed,
    );
    let status_code = match error.reason {
        ConnectionReason::InvalidInput
        | ConnectionReason::ExpiredFlow
        | ConnectionReason::UpstreamRejected => ErrorStatusCode::BAD_REQUEST,
        ConnectionReason::AccountMismatch
        | ConnectionReason::SessionChanged
        | ConnectionReason::InProgress => ErrorStatusCode::CONFLICT,
        ConnectionReason::RateLimited => ErrorStatusCode::TOO_MANY_REQUESTS,
        ConnectionReason::Timeout => ErrorStatusCode::GATEWAY_TIMEOUT,
        ConnectionReason::Configuration
        | ConnectionReason::Persistence
        | ConnectionReason::Connection => ErrorStatusCode::SERVICE_UNAVAILABLE,
        _ => ErrorStatusCode::BAD_GATEWAY,
    };
    let mut headers = http::HeaderMap::new();
    headers.insert(
        http::header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    if let Some(seconds) = error.retry_after()
        && let Ok(value) = HeaderValue::from_str(&seconds.max(1).to_string())
    {
        headers.insert(http::header::RETRY_AFTER, value);
    }
    let message = error.to_string();
    HttpError {
        status_code,
        error_code: Some(error.code()),
        external_message: message.clone(),
        internal_message: message,
        headers: Some(Box::new(headers)),
    }
}

#[endpoint {method=GET,path="/v1/amazon",tags=["amazon"]}]
async fn amazon_status(
    request: RequestContext<Arc<Context>>,
) -> Result<
    HttpResponseHeaders<HttpResponseOk<crate::amazon::AmazonStatus>, PrivateHeaders>,
    HttpError,
> {
    require_owner(&request).await?;
    let status = if let Some(client) = &request.context().amazon {
        client.status().await
    } else {
        Default::default()
    };
    Ok(HttpResponseHeaders::new(
        HttpResponseOk(status),
        private_headers(),
    ))
}

#[endpoint {method=POST,path="/v1/amazon/sign-in",tags=["amazon"]}]
async fn amazon_sign_in(
    request: RequestContext<Arc<Context>>,
) -> Result<HttpResponseHeaders<HttpResponseOk<crate::amazon::SignIn>, PrivateHeaders>, HttpError> {
    require_owner(&request).await?;
    let _management = request.context().amazon_management.lock().await;
    let owner = authenticate(&request, false).await?.actor;
    let result = amazon_client(&request)?
        .begin_sign_in(&owner)
        .await
        .map_err(amazon_error)?;
    Ok(HttpResponseHeaders::new(
        HttpResponseOk(result),
        private_headers(),
    ))
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct AmazonComplete {
    flow_id: String,
    landing_url: String,
}

#[endpoint {method=POST,path="/v1/amazon/complete",tags=["amazon"]}]
async fn amazon_complete(
    request: RequestContext<Arc<Context>>,
    body: TypedBody<AmazonComplete>,
) -> Result<
    HttpResponseHeaders<HttpResponseOk<crate::amazon::AmazonStatus>, PrivateHeaders>,
    HttpError,
> {
    require_owner(&request).await?;
    let _management = request.context().amazon_management.lock().await;
    let owner = authenticate(&request, false).await?.actor;
    let input = body.into_inner();
    let client = amazon_client(&request)?;
    let started = std::time::Instant::now();
    let result = client
        .complete_sign_in(&owner, &input.flow_id, &input.landing_url)
        .await
        .map_err(|error| amazon_connection_error(&request, error, started.elapsed()))?;
    if result.imports_enabled {
        if let Some(scope) = client.tracking_scope().await {
            request.context().store.resume_amazon(&scope).await?;
        }
        crate::amazon_sync::AmazonDiscoveryWorker::enabled(&request.context().store).await?;
    }
    Ok(HttpResponseHeaders::new(
        HttpResponseOk(result),
        private_headers(),
    ))
}

#[derive(Serialize, JsonSchema)]
struct AmazonPreview {
    packages: Vec<AmazonPreviewParcel>,
    deferred: usize,
    deferred_reasons: crate::amazon::DeferredCounts,
    complete: bool,
    has_more: bool,
}
#[derive(Serialize, JsonSchema)]
struct AmazonPreviewParcel {
    title: String,
    order_reference: String,
    tracking: Tracking,
}

#[endpoint {method=POST,path="/v1/amazon/preview",tags=["amazon"]}]
async fn amazon_preview(
    request: RequestContext<Arc<Context>>,
) -> Result<HttpResponseHeaders<HttpResponseOk<AmazonPreview>, PrivateHeaders>, HttpError> {
    require_owner(&request).await?;
    let started = std::time::Instant::now();
    let result = amazon_client(&request)?.preview().await.map_err(|error| {
        let mut response = amazon_connection_error(&request, error, started.elapsed());
        response.error_code = response
            .error_code
            .map(|code| code.replacen("amazon_connect_", "amazon_preview_", 1));
        response
    })?;
    slog::info!(request.log, "amazon_preview";
        "provider"=>"amazon_account", "request_id"=>request.request_id.clone(),
        "verified_parcels"=>result.parcels.len(),
        "deferred_link"=>result.deferred_reasons.unsupported_link,
        "deferred_identity"=>result.deferred_reasons.missing_identity,
        "deferred_product"=>result.deferred_reasons.missing_product,
        "deferred_tracking"=>result.deferred_reasons.unverified_tracking,
        "deferred_limit"=>result.deferred_reasons.request_limit);
    let packages = result
        .parcels
        .into_iter()
        .map(|p| AmazonPreviewParcel {
            title: p.title,
            order_reference: p.order_reference,
            tracking: Tracking {
                carrier: p.tracker.carrier,
                number: p.tracker.tracking_code,
                recipient_url: None,
            },
        })
        .collect();
    Ok(HttpResponseHeaders::new(
        HttpResponseOk(AmazonPreview {
            packages,
            deferred: result.deferred,
            deferred_reasons: result.deferred_reasons,
            complete: result.complete,
            has_more: result.has_more,
        }),
        private_headers(),
    ))
}

/// Verify and adopt one existing Amazon shipment without enabling new imports.
#[endpoint {method=POST,path="/v1/packages/{id}/amazon",tags=["amazon"]}]
async fn shipment_use_amazon(
    request: RequestContext<Arc<Context>>,
    path: Path<ShipmentPath>,
) -> Result<ShipmentResponse, HttpError> {
    require_owner(&request).await?;
    let expected_revision = revision(&request)?;
    let context = request.context();
    let _management = context.amazon_management.lock().await;
    let current = context.store.get(path.into_inner().id).await?;
    if current.revision != expected_revision {
        return Err(crate::error::Error::Precondition.into());
    }
    if current.archived
        || current.direction != Direction::Inbound
        || current.tracking.carrier != crate::carrier::Carrier::AmazonMcf
        || current.sync.provider != ProviderId::AfterShip
    {
        return Err(crate::error::Error::Conflict(
            "Select an active inbound AfterShip Amazon shipment".into(),
        )
        .into());
    }
    let order = current.order_reference.as_deref().ok_or_else(|| {
        client_error(
            StatusCode::BAD_REQUEST,
            "An Amazon order reference is required",
        )
    })?;
    let client = amazon_client(&request)?;
    let started = std::time::Instant::now();
    // The legacy AfterShip choice conflated consumer-account deliveries with
    // MCF. Require the account parser's distinct carrier, exact order and number.
    let expected = Tracking {
        carrier: crate::carrier::Carrier::AmazonAccount,
        ..current.tracking.clone()
    };
    let verified = client
        .verify_existing(order, &current.title, &expected)
        .await
        .map_err(|error| amazon_connection_error(&request, error, started.elapsed()))?;
    // Fence account replacement while the selected record's transaction commits.
    let _guard = client
        .tracking_guard(verified.generation)
        .await
        .map_err(amazon_error)?;
    Ok(shipment_response(
        context
            .store
            .adopt_amazon(current.id, expected_revision, &verified.parcel)
            .await?,
    ))
}

#[endpoint {method=POST,path="/v1/amazon/enable",tags=["amazon"]}]
async fn amazon_enable(
    request: RequestContext<Arc<Context>>,
) -> Result<
    HttpResponseHeaders<HttpResponseOk<crate::amazon::AmazonStatus>, PrivateHeaders>,
    HttpError,
> {
    require_owner(&request).await?;
    let _management = request.context().amazon_management.lock().await;
    let client = amazon_client(&request)?;
    let was_enabled = client.status().await.imports_enabled;
    let result = client.enable_imports().await.map_err(amazon_error)?;
    if !was_enabled {
        if let Some(scope) = client.tracking_scope().await {
            request.context().store.resume_amazon(&scope).await?;
        }
        crate::amazon_sync::AmazonDiscoveryWorker::enabled(&request.context().store).await?;
    }
    Ok(HttpResponseHeaders::new(
        HttpResponseOk(result),
        private_headers(),
    ))
}

#[endpoint {method=POST,path="/v1/amazon/refresh",tags=["amazon"]}]
async fn amazon_refresh(
    request: RequestContext<Arc<Context>>,
) -> Result<HttpResponseUpdatedNoContent, HttpError> {
    require_owner(&request).await?;
    let _management = request.context().amazon_management.lock().await;
    crate::amazon_sync::AmazonDiscoveryWorker::queue(&request.context().store).await?;
    Ok(HttpResponseUpdatedNoContent())
}

#[endpoint {method=DELETE,path="/v1/amazon",tags=["amazon"]}]
async fn amazon_disconnect(
    request: RequestContext<Arc<Context>>,
) -> Result<HttpResponseUpdatedNoContent, HttpError> {
    require_owner(&request).await?;
    let _management = request.context().amazon_management.lock().await;
    amazon_client(&request)?
        .disconnect()
        .await
        .map_err(amazon_error)?;
    request.context().store.pause_amazon().await?;
    Ok(HttpResponseUpdatedNoContent())
}

/// Read local installation checks without contacting EasyPost.
#[endpoint {method=GET,path="/v1/installation",tags=["system"]}]
async fn installation(
    request: RequestContext<Arc<Context>>,
) -> Result<HttpResponseOk<InstallationReport>, HttpError> {
    require_owner(&request).await?;
    installation_report(&request).await.map(HttpResponseOk)
}

/// Explicitly check EasyPost using a read-only request, cached for one minute.
#[endpoint {method=POST,path="/v1/installation/check",tags=["system"]}]
async fn installation_check(
    request: RequestContext<Arc<Context>>,
) -> Result<HttpResponseOk<InstallationReport>, HttpError> {
    require_owner(&request).await?;
    let context = request.context();
    let provider = context
        .provider(ProviderId::EasyPost)
        .map(|provider| provider.for_request(&request.request_id, None));
    context
        .installation
        .check_provider(provider.as_deref(), &context.store)
        .await?;
    installation_report(&request).await.map(HttpResponseOk)
}

/// Report a successful integration poll and its Supervisor backup inventory.
#[endpoint {method=POST,path="/v1/integration/presence",tags=["system"]}]
async fn integration_presence(
    request: RequestContext<Arc<Context>>,
    body: TypedBody<IntegrationPresence>,
) -> Result<HttpResponseUpdatedNoContent, HttpError> {
    let principal = authenticate(&request, false).await?;
    if !principal.integration {
        return Err(client_error(
            StatusCode::FORBIDDEN,
            "integration credential required",
        ));
    }
    let presence = body.into_inner();
    if !valid_presence(&presence) {
        return Err(client_error(
            StatusCode::BAD_REQUEST,
            "invalid integration presence",
        ));
    }
    request.context().installation.presence(presence).await;
    Ok(HttpResponseUpdatedNoContent())
}

async fn require_owner(request: &RequestContext<Arc<Context>>) -> Result<(), HttpError> {
    if !authenticate(request, false).await?.owner {
        return Err(client_error(
            StatusCode::FORBIDDEN,
            "owner credential required",
        ));
    }
    Ok(())
}

/// List active agents without exposing their credentials or credential hashes.
#[endpoint {method=GET,path="/v1/agents",tags=["agents"]}]
async fn agents_list(
    request: RequestContext<Arc<Context>>,
) -> Result<HttpResponseHeaders<HttpResponseOk<AgentCredentials>, PrivateHeaders>, HttpError> {
    require_owner(&request).await?;
    Ok(HttpResponseHeaders::new(
        HttpResponseOk(request.context().store.agents().await?),
        private_headers(),
    ))
}

/// Generate a separate ingestion credential. The token is returned only once.
#[endpoint {method=POST,path="/v1/agents",tags=["agents"]}]
async fn agents_create(
    request: RequestContext<Arc<Context>>,
    body: TypedBody<CreateAgent>,
) -> Result<
    HttpResponseHeaders<HttpResponseCreated<CreatedAgentCredential>, PrivateHeaders>,
    HttpError,
> {
    require_owner(&request).await?;
    let token = format!(
        "shp_{}",
        crate::config::random_token()
            .map_err(|_| { HttpError::for_internal_error("generate agent credential".into()) })?
    );
    let digest: [u8; 32] = Sha256::digest(&token).into();
    let credential = request
        .context()
        .store
        .create_agent(&body.into_inner().name, &digest)
        .await?;
    Ok(HttpResponseHeaders::new(
        HttpResponseCreated(CreatedAgentCredential { credential, token }),
        private_headers(),
    ))
}

/// Revoke one agent. Subsequent authentications consult the database directly.
#[endpoint {method=DELETE,path="/v1/agents/{id}",tags=["agents"]}]
async fn agent_revoke(
    request: RequestContext<Arc<Context>>,
    path: Path<ShipmentPath>,
) -> Result<HttpResponseUpdatedNoContent, HttpError> {
    require_owner(&request).await?;
    if !request
        .context()
        .store
        .revoke_agent(path.into_inner().id)
        .await?
    {
        return Err(client_error(StatusCode::NOT_FOUND, "agent not found"));
    }
    Ok(HttpResponseUpdatedNoContent())
}

async fn installation_report(
    request: &RequestContext<Arc<Context>>,
) -> Result<InstallationReport, HttpError> {
    let context = request.context();
    // Test the actual database connection, rather than inferring it from uptime.
    sqlx::query_scalar::<_, i64>("SELECT 1")
        .fetch_one(request.context().store.pool())
        .await
        .map_err(crate::error::Error::from)?;
    context
        .installation
        .restore_provider_check(
            context.provider(ProviderId::EasyPost).as_deref(),
            &context.store,
        )
        .await?;
    Ok(request
        .context()
        .installation
        .report(request.context().provider(ProviderId::EasyPost).is_some())
        .await)
}

#[endpoint {method=GET,path="/openapi.json",tags=["system"]}]
async fn schema(
    request: RequestContext<Arc<Context>>,
) -> Result<HttpResponseOk<serde_json::Value>, HttpError> {
    ingress_access(&request)?;
    Ok(HttpResponseOk(openapi().map_err(|error| {
        HttpError::for_internal_error(error.to_string())
    })?))
}

fn static_response(
    content: impl Into<Body>,
    content_type: &'static str,
) -> Result<Response<Body>, HttpError> {
    static_response_with_cache(content, content_type, "no-store")
}

fn app_asset(
    request: &RequestContext<Arc<Context>>,
    content: &'static str,
    mime: &'static str,
) -> Result<Response<Body>, HttpError> {
    ingress_access(request)?;
    static_response_with_cache(
        content,
        mime,
        ha_app_ui::cache_control_for(env!("HA_APP_ASSET_ID"), request.request.uri().query()),
    )
}

fn static_response_with_cache(
    content: impl Into<Body>,
    content_type: &'static str,
    cache_control: &'static str,
) -> Result<Response<Body>, HttpError> {
    Response::builder().header("content-type",content_type).header("cache-control", cache_control)
        .header("content-security-policy","default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'")
        .header("x-content-type-options","nosniff").body(content.into()).map_err(|error|HttpError::for_internal_error(error.to_string()))
}

#[endpoint {method=GET,path="/",tags=["web"]}]
async fn index(request: RequestContext<Arc<Context>>) -> Result<Response<Body>, HttpError> {
    ingress_access(&request)?;
    let states: String = crate::pickup::models::PostalState::ALL
        .iter()
        .map(|state| {
            format!(
                "<option value=\"{}\">{}</option>",
                state.as_str(),
                state.name()
            )
        })
        .collect();
    static_response(
        ha_app_ui::web_asset!("index.html")
            .replace("<!-- POSTAL_STATES -->", &states)
            .replace(
                "data-home-assistant=\"false\"",
                if request.context().ingress_peer.is_some() {
                    "data-home-assistant=\"true\""
                } else {
                    "data-home-assistant=\"false\""
                },
            ),
        "text/html; charset=utf-8",
    )
}
#[endpoint {method=GET,path="/connection.js",tags=["web"]}]
async fn connection_script(
    request: RequestContext<Arc<Context>>,
) -> Result<Response<Body>, HttpError> {
    app_asset(
        &request,
        ha_app_ui::web_asset!("connection.js"),
        "text/javascript; charset=utf-8",
    )
}
#[endpoint {method=GET,path="/app.js",tags=["web"]}]
async fn script(request: RequestContext<Arc<Context>>) -> Result<Response<Body>, HttpError> {
    app_asset(
        &request,
        ha_app_ui::web_asset!("app.js"),
        "text/javascript; charset=utf-8",
    )
}
#[endpoint {method=GET,path="/app-kit.js",tags=["web"]}]
async fn kit_script(request: RequestContext<Arc<Context>>) -> Result<Response<Body>, HttpError> {
    ingress_access(&request)?;
    static_response_with_cache(
        ha_app_ui::SCRIPT,
        "text/javascript; charset=utf-8",
        ha_app_ui::asset_cache_control(request.request.uri().query()),
    )
}
#[endpoint {method=GET,path="/app-kit.css",tags=["web"]}]
async fn kit_style(request: RequestContext<Arc<Context>>) -> Result<Response<Body>, HttpError> {
    ingress_access(&request)?;
    static_response_with_cache(
        ha_app_ui::STYLESHEET,
        "text/css; charset=utf-8",
        ha_app_ui::asset_cache_control(request.request.uri().query()),
    )
}
#[endpoint {method=GET,path="/shell.js",tags=["web"]}]
async fn shell_script(request: RequestContext<Arc<Context>>) -> Result<Response<Body>, HttpError> {
    app_asset(
        &request,
        ha_app_ui::web_asset!("shell.js"),
        "text/javascript; charset=utf-8",
    )
}
#[endpoint {method=GET,path="/dates.js",tags=["web"]}]
async fn date_script(request: RequestContext<Arc<Context>>) -> Result<Response<Body>, HttpError> {
    app_asset(
        &request,
        ha_app_ui::web_asset!("dates.js"),
        "text/javascript; charset=utf-8",
    )
}
#[endpoint {method=GET,path="/parcel-links.js",tags=["web"]}]
async fn parcel_links_script(
    request: RequestContext<Arc<Context>>,
) -> Result<Response<Body>, HttpError> {
    app_asset(
        &request,
        ha_app_ui::web_asset!("parcel-links.js"),
        "text/javascript; charset=utf-8",
    )
}
#[endpoint {method=GET,path="/pickups.js",tags=["web"]}]
async fn pickups_javascript(
    request: RequestContext<Arc<Context>>,
) -> Result<Response<Body>, HttpError> {
    app_asset(
        &request,
        ha_app_ui::web_asset!("pickups.js"),
        "text/javascript; charset=utf-8",
    )
}

#[endpoint {method=GET,path="/amazon-settings.js",tags=["web"]}]
async fn amazon_settings_script(
    request: RequestContext<Arc<Context>>,
) -> Result<Response<Body>, HttpError> {
    app_asset(
        &request,
        ha_app_ui::web_asset!("amazon-settings.js"),
        "text/javascript; charset=utf-8",
    )
}
#[endpoint {method=GET,path="/api-error.js",tags=["web"]}]
async fn api_error_script(
    request: RequestContext<Arc<Context>>,
) -> Result<Response<Body>, HttpError> {
    app_asset(
        &request,
        ha_app_ui::web_asset!("api-error.js"),
        "text/javascript; charset=utf-8",
    )
}
#[endpoint {method=GET,path="/style.css",tags=["web"]}]
async fn style(request: RequestContext<Arc<Context>>) -> Result<Response<Body>, HttpError> {
    app_asset(
        &request,
        ha_app_ui::web_asset!("style.css"),
        "text/css; charset=utf-8",
    )
}

pub fn description() -> Result<ApiDescription<Arc<Context>>> {
    let mut api = ApiDescription::new();
    let endpoints: [dropshot::ApiEndpoint<Arc<Context>>; 44] = [
        packages_list.into(),
        package_resolve.into(),
        carriers_list.into(),
        packages_create.into(),
        shipment_get.into(),
        shipment_update.into(),
        shipment_source.into(),
        override_set.into(),
        override_clear.into(),
        shipment_archive.into(),
        shipment_restore.into(),
        shipment_refresh.into(),
        shipment_events.into(),
        delivery_estimates.into(),
        state_events.into(),
        summary.into(),
        system.into(),
        amazon_status.into(),
        amazon_sign_in.into(),
        amazon_complete.into(),
        amazon_preview.into(),
        shipment_use_amazon.into(),
        amazon_enable.into(),
        amazon_refresh.into(),
        amazon_disconnect.into(),
        amazon_settings_script.into(),
        pickups_javascript.into(),
        api_error_script.into(),
        installation.into(),
        installation_check.into(),
        integration_presence.into(),
        agents_list.into(),
        agents_create.into(),
        agent_revoke.into(),
        schema.into(),
        index.into(),
        script.into(),
        kit_script.into(),
        kit_style.into(),
        shell_script.into(),
        connection_script.into(),
        date_script.into(),
        parcel_links_script.into(),
        style.into(),
    ];
    for endpoint in endpoints {
        api.register(endpoint).context("register API endpoint")?;
    }
    crate::pickup::api::register(&mut api)?;
    Ok(api)
}

pub fn openapi() -> Result<serde_json::Value> {
    description()?.openapi("Packages API",semver::Version::parse(env!("CARGO_PKG_VERSION"))?)
        .description("Persistent local shipment records, manual corrections, and carrier synchronization. Use a Bearer owner or ingestion token. Creates require Idempotency-Key; writes to an existing shipment require its quoted revision in If-Match.")
        .json().map_err(Into::into)
}

pub fn start(bind: SocketAddr, context: Arc<Context>) -> Result<HttpServer<Arc<Context>>> {
    start_with_logger(bind, context, crate::logging::logger())
}

pub fn start_with_logger(
    bind: SocketAddr,
    context: Arc<Context>,
    logger: slog::Logger,
) -> Result<HttpServer<Arc<Context>>> {
    HttpServerStarter::new(
        &ConfigDropshot {
            bind_address: bind,
            default_request_body_max_bytes: 64 * 1024,
            default_handler_task_mode: dropshot::HandlerTaskMode::Detached,
            ..Default::default()
        },
        description()?,
        context,
        &logger,
    )
    .map_err(|error| anyhow!("start server: {error}"))
    .map(HttpServerStarter::start)
}
