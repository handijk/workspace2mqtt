FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
# --ignore-scripts: no native add-ons are needed
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY index.js config.js ./
COPY lib/ ./lib/

# config only via environment (WORKSPACE2MQTT_*, see README); the cursor and the snapshot in /data
ENV NODE_ENV=production \
    WORKSPACE2MQTT_MQTT_URL=mqtt://localhost \
    WORKSPACE2MQTT_NAME=workspace \
    WORKSPACE2MQTT_DATA_DIR=/data \
    WORKSPACE2MQTT_VERBOSITY=info

RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node

ENTRYPOINT ["node", "index.js"]
