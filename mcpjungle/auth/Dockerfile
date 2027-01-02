# mcp-auth 檢查服務:零依賴的 Node 22 映像,只跑這幾支 .mjs。
# build context 是本資料夾(mcpjungle/auth),見根目錄 compose.yaml 的 mcp-auth 服務。
FROM node:22-alpine

WORKDIR /app
COPY package.json server.mjs auth-core.mjs cache.mjs youtrack.mjs access-map.json ./

# 跑在容器裡不需要 root
USER node
EXPOSE 8080

# 對照表預設用映像內附的;compose 另掛 repo 的 access-map.json 蓋過它(改對照表改 repo 檔即可,不用重 build)
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
