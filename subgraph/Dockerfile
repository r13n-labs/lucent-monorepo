# The node image with Lucent's ledger fetch (docker/stellar-ledger-fetch.cjs).
# Pinned by digest: a tag can be republished. docker/upstream.sha256 lists
# every upstream file the replacement depends on, so a base image bump fails
# here until the replacement is re-validated against it.
FROM subquerynetwork/subql-node-stellar:v6.2.0@sha256:b8cb989e736cc27676a1689a02a4ab6ef8d15600197cc9d11f7e52c1b670cbb4 AS node
USER root
COPY docker/upstream.sha256 /tmp/upstream.sha256
COPY docker/stellar-ledger-fetch.cjs /usr/local/lib/node_modules/@subql/node-stellar/dist/stellar/lucent-ledger-fetch.js
RUN cd /usr/local/lib/node_modules/@subql/node-stellar/dist \
  && sha256sum -c /tmp/upstream.sha256 \
  && rm /tmp/upstream.sha256 \
  && printf '\n%s\n' 'require("./lucent-ledger-fetch.js").install(exports.StellarApi);' >> stellar/api.stellar.js \
  && grep -qx 'require("./lucent-ledger-fetch.js").install(exports.StellarApi);' stellar/api.stellar.js
USER 1000

FROM node:22-alpine AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.scripts.json project.ts schema.graphql ./
COPY src ./src
COPY scripts ./scripts
RUN npm run codegen && npm run typecheck && npm run build

FROM node
WORKDIR /app
COPY --from=build /build/dist ./dist
COPY --from=build /build/project.yaml /build/schema.graphql ./
