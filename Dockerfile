FROM node:24-bookworm
WORKDIR /opt/devloop
COPY src/browser-worker.ts ./src/
CMD ["node","--version"]
