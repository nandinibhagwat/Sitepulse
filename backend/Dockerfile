FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates python3 python3-aiohttp python3-aiomysql python3-bs4 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY backend/package*.json ./
RUN npm install --omit=dev
COPY backend ./backend
COPY crawler ./crawler
COPY sitepulse.py report.py requirements.txt ./
WORKDIR /app/backend
EXPOSE 5000
CMD ["npm", "start"]
