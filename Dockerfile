# ---- 构建阶段：安装依赖并构建静态资源 ----
FROM node:22-alpine AS build
WORKDIR /app

# 使用国内镜像源，避免构建时拉取 npm 官方源失败
RUN npm config set registry https://registry.npmmirror.com

# 先拷贝依赖清单以利用层缓存
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

# 拷贝源码并构建（tsc 类型检查 + vite 打包）
COPY . .
RUN npm run build

# ---- 运行阶段：nginx 托管静态文件 ----
FROM nginx:1.27-alpine AS runtime
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=10s --timeout=3s CMD wget -qO- http://127.0.0.1/ >/dev/null 2>&1 || exit 1
CMD ["nginx", "-g", "daemon off;"]
