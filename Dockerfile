FROM node:24-bookworm
WORKDIR /opt/devloop
COPY package*.json ./
RUN npm ci --omit=dev
ARG CLAUDE_CODE_VERSION
RUN if [ -n "$CLAUDE_CODE_VERSION" ]; then \
      npm install -g "@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION" && \
      node "$(npm root -g)/@anthropic-ai/claude-code/install.cjs" && \
      claude --version; \
    fi
COPY src/ ./src/
ENV PATH="/opt/devloop/node_modules/.bin:${PATH}"
CMD ["node","/opt/devloop/src/worker.ts"]
