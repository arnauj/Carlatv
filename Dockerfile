# ---- 1. Frontend (React + Vite) ----
FROM node:22-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# ---- 2. Servidor (Rust) ----
FROM rust:1-bookworm AS server
WORKDIR /server
COPY server/Cargo.toml server/Cargo.lock ./
RUN mkdir src && echo 'fn main(){}' > src/main.rs && cargo build --release && rm -rf src
COPY server/src ./src
RUN touch src/main.rs && cargo build --release

# ---- 3. Imagen final (con ffmpeg para el modo compatible) ----
FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=server /server/target/release/carlatv-server /app/carlatv-server
COPY --from=web /web/dist /app/web
ENV STATIC_DIR=/app/web DATA_DIR=/data BIND=0.0.0.0:8080
VOLUME /data
EXPOSE 8080
CMD ["/app/carlatv-server"]
