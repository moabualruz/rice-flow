# PostgreSQL for the rice-flow store: the contrib extensions the store requires (pg_trgm, unaccent, fuzzystrmatch,
# btree_gin) ship with the image; rum (PostgreSQL License) comes from the PGDG repository the image already trusts.
# ParadeDB pg_search is AGPL-3.0 and is never installed here (see ../README.md).
FROM postgres:17.7-bookworm
RUN apt-get update \
  && apt-get install -y --no-install-recommends postgresql-17-rum \
  && rm -rf /var/lib/apt/lists/*
COPY initdb/ /docker-entrypoint-initdb.d/
