# syntax=docker/dockerfile:1.7
# Build context is the repository root, because the web build needs shared/ and the npm
# workspace (root package.json and lockfile) that web shares with the other packages.

# Base images are pinned by digest for reproducible builds. Refresh with
#   docker buildx imagetools inspect <image:tag>
FROM node:24-alpine@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8 AS build
WORKDIR /repo
# npm ci checks every workspace against the lockfile, so all workspace manifests come first.
COPY package.json package-lock.json .prettierrc ./
COPY web/package.json web/
COPY packages/vault-core/package.json packages/vault-core/
COPY packages/design-tokens/package.json packages/design-tokens/
COPY extension/package.json extension/
# Only web and the shared packages it uses. The extension's build tools stay out of the image.
RUN npm ci --no-audit --no-fund --workspace web
COPY shared shared
COPY packages packages
COPY web web
WORKDIR /repo/web
RUN npm run build

# The official image on the stable branch, run unprivileged by this file (decision 047). Its
# nginx user is uid and gid 101, which deploy/k8s/web.yaml runs as.
FROM nginx:1.30.9-alpine@sha256:f4d899d80aace5e118306956588eb256be0a1bcac97058d98e4788cd1c9082d5
# Pull in Alpine security fixes newer than the base image, and drop curl, which nothing
# here uses. Health checks rely on busybox wget. The instruction text never changes, so
# without APK_REFRESH Docker would reuse a cached layer and ship packages from whenever it
# was first built. CI passes the commit SHA, so this layer and the small ones after it are
# rebuilt every time while the npm and Angular build stage stays cached.
ARG APK_REFRESH=unset
USER root
RUN echo "apk refresh ${APK_REFRESH}" && apk upgrade --no-cache && apk del --no-cache curl
# The stock site config is replaced by a template rendered at start, see nginx/default.conf.template.
# The root filesystem is read only at runtime, so the entrypoint renders into /tmp. The template
# sits in a conf.d subfolder because the entrypoint creates that subfolder below the output
# directory, which therefore holds nothing but rendered site configs for nginx.conf to include.
RUN rm -f /etc/nginx/conf.d/default.conf
COPY web/nginx/nginx.conf /etc/nginx/nginx.conf
COPY web/nginx/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY web/nginx/default.conf.template /etc/nginx/templates/conf.d/default.conf.template
COPY --from=build /repo/web/dist/r16a-vault-web/browser /usr/share/nginx/html
# Notices for every bundled npm package, linked from Settings.
COPY --from=build /repo/web/dist/r16a-vault-web/3rdpartylicenses.txt /usr/share/nginx/html/licenses/third-party.txt
ENV R16A_BACKEND_UPSTREAM=backend:8081 R16A_WEB_LISTEN=8080 \
    R16A_ANDROID_PACKAGE=dev.r16a.r16a_vault R16A_ANDROID_CERT_FINGERPRINTS= R16A_APPLE_APP_IDS= \
    R16A_FILE_BODY_LIMIT=26m NGINX_ENVSUBST_OUTPUT_DIR=/tmp
USER 101:101
EXPOSE 8080
