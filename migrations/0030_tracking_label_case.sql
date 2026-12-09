-- Keep one local owner across carriers and archives without changing the
-- spelling sent to the carrier or embedded in a recipient link.
DROP INDEX shipments_tracking_number;
CREATE UNIQUE INDEX shipments_tracking_number ON shipments (tracking_number COLLATE NOCASE);

-- Alternate spellings share a registry claim, but a provider attempt still
-- belongs to its exact wire label. Both checks start with this index.
DROP INDEX tracking_verifications_number_idx;
CREATE INDEX tracking_verifications_number_idx
    ON tracking_verifications (tracking_number COLLATE NOCASE);
