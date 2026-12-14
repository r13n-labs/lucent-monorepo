-- Only runs for a fresh development database. Existing databases need an
-- explicit, backed-up migration; do not delete their volumes to apply this.
CREATE EXTENSION IF NOT EXISTS btree_gist;
