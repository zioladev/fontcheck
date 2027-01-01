# Container image for fontcheck: Node plus Playwright's headless Chromium.
FROM node:22-bookworm-slim
WORKDIR /app

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Lockfile first so the install layer caches; npm ci fails on any mismatch.
# Then the Chromium headless shell that matches the pinned Playwright, with
# the system libraries and fonts it needs.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
 && npx playwright install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm

COPY server.mjs ./
COPY lib ./lib
COPY public ./public

# Run as the unprivileged user that ships with the Node image.
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
