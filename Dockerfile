FROM eclipse-temurin:25-jre-jammy

COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node

RUN apt-get update && apt-get install -y --no-install-recommends unzip curl ca-certificates tar \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /install
# Utilise bin/hytale-downloader-linux-amd64 s'il existe, sinon télécharge la dernière version officielle
COPY bin/ /install/bin/
RUN if [ -f bin/hytale-downloader-linux-amd64 ]; then cp bin/hytale-downloader-linux-amd64 ./; \
    else curl -fsSL -o dl.zip https://downloader.hytale.com/hytale-downloader.zip && unzip -o dl.zip && rm dl.zip; fi \
 && chmod +x hytale-downloader-linux-amd64 && rm -rf bin

COPY panel/ /panel/
ENV HYTALE_DIR=/hytale PANEL_PORT=8080 DOWNLOADER=/install/hytale-downloader-linux-amd64
VOLUME /hytale
EXPOSE 5520/udp 8080/tcp
WORKDIR /hytale
CMD ["node", "/panel/server.js"]
