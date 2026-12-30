FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS build
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev linux-libc-dev fonts-dejavu-core fonts-dejavu-extra && rm -rf /var/lib/apt/lists/*
COPY packages/extraction/package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY packages/extraction/tsconfig.json ./
COPY packages/extraction/src ./src
RUN npm run build && rm dist/*.test.js && npm prune --omit=dev --ignore-scripts --no-audit --no-fund
# A job may read the package of its program and nothing around it, so its libraries go in there.
RUN cd node_modules && mkdir @librechat/documents/node_modules && \
    find . -mindepth 1 -maxdepth 1 ! -name @librechat ! -name '.*' -exec mv -t @librechat/documents/node_modules {} +
COPY packages/extraction/fonts.conf node_modules/@librechat/documents/fonts/
RUN cd /usr/share/fonts/truetype/dejavu && \
    cp DejaVuSans.ttf DejaVuSans-*.ttf DejaVuSansMono*.ttf DejaVuSerif.ttf DejaVuSerif-*.ttf /build/node_modules/@librechat/documents/fonts/
COPY packages/extraction/native ./native
RUN cd native && \
    gcc -O2 -Wall -Wextra -Werror -o guard guard.c && \
    gcc -O2 -Wall -Wextra -Werror -o gateway gateway.c && \
    gcc -O2 -Wall -Wextra -Werror -shared -fPIC -o seal.so seal.c

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends libstdc++6 libatomic1 && rm -rf /var/lib/apt/lists/*
# Programs that nobody can read but root: the kernel then closes their processes to each other.
COPY --from=build --chmod=0111 /usr/local/bin/node /usr/local/bin/node
COPY --from=build --chmod=0111 /build/native/guard /build/native/gateway /opt/extraction/native/
COPY --from=build --chmod=0444 /build/native/seal.so /build/native/sealed.cjs /opt/extraction/native/
COPY --from=build /build/dist /opt/extraction/dist
COPY --from=build /build/node_modules /opt/extraction/node_modules
COPY --chmod=0444 packages/extraction/package.json /opt/extraction/package.json
RUN groupadd -g 10001 extraction && useradd -u 10001 -g extraction -M extraction && \
    mkdir -p /run/extraction /run/extraction-verifier /jobs && \
    chown extraction:extraction /run/extraction /run/extraction-verifier /jobs && \
    chmod 0755 /run/extraction /run/extraction-verifier && chmod 0700 /jobs
USER 10001:10001
WORKDIR /opt/extraction
HEALTHCHECK --interval=10s --timeout=2s --start-period=20s --retries=3 CMD ["/opt/extraction/native/gateway", "node", "dist/health.js"]
ENTRYPOINT ["/opt/extraction/native/gateway"]
CMD ["node", "dist/main.js"]

FROM build AS probes
COPY packages/extraction/tests /tests
RUN cd /tests && \
    gcc -O2 -Wall -Wextra -Werror -shared -fPIC -o probe/probe.so probe/probe.c && \
    gcc -O2 -Wall -Wextra -Werror -o gateway gateway.c && \
    gcc -O2 -Wall -Wextra -Werror -o block block.c && \
    install -m 0111 /build/native/seal.so unreadable.so

FROM runtime AS qualification
COPY --from=probes /tests /tests

# The default target, without the tests.
FROM runtime
