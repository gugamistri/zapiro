# syntax=docker/dockerfile:1
# Servidor de transcrição TinyASR (Apache 2.0) compatível com POST /v1/audio/transcriptions.
# Modelos baixados no build, fixados por revisão e verificados por SHA-256 do .gz.
# No Compose, o serviço roda só na rede interna tinyasr-internal (sem rota externa);
# curl fica na imagem apenas para o HEALTHCHECK local.

FROM rust:1.91-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY vendor ./vendor
COPY src ./src
RUN cargo build --release --locked --bin transcribe-tinyasr

FROM debian:bookworm-slim AS models
ARG HF_REVISION=0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239
ARG MODEL_PACK=en-es-it-pt
ARG MODEL_SHA256=7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20
ARG VAD_SHA256=4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /models
RUN base="https://huggingface.co/TelegramMessenger/TinyASR/resolve/${HF_REVISION}/models" \
 && curl -fsSL -o model.tzf.gz "${base}/${MODEL_PACK}.tzf.gz" \
 && curl -fsSL -o silero_vad.onnx.gz "${base}/silero_vad.onnx.gz" \
 && echo "${MODEL_SHA256}  model.tzf.gz" | sha256sum -c - \
 && echo "${VAD_SHA256}  silero_vad.onnx.gz" | sha256sum -c - \
 && gunzip -c model.tzf.gz > /models/model.tzf \
 && gunzip -c silero_vad.onnx.gz > /models/silero_vad.onnx \
 && rm -f model.tzf.gz silero_vad.onnx.gz

FROM debian:bookworm-slim
# curl é usado somente pelo HEALTHCHECK local em 127.0.0.1; o binário não faz saída HTTP.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin tinyasr
COPY --from=build /src/target/release/transcribe-tinyasr /usr/local/bin/transcribe-tinyasr
COPY --from=models /models/model.tzf /models/model.tzf
COPY --from=models /models/silero_vad.onnx /models/silero_vad.onnx
COPY LICENSE-tinyasr NOTICE /usr/share/doc/tinyasr/
ENV TINYASR_MODEL_PATH=/models/model.tzf \
    TINYASR_VAD_PATH=/models/silero_vad.onnx \
    TINYASR_THREADS=1 \
    TINYASR_DEFAULT_LANGUAGE=pt \
    PORT=8000
USER 10001
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["curl", "--fail", "--silent", "http://127.0.0.1:8000/health"]
ENTRYPOINT ["/usr/local/bin/transcribe-tinyasr"]
