FROM nginxinc/nginx-unprivileged:1.27-alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html styles.css favicon.svg /usr/share/nginx/html/
COPY privacy/index.html /usr/share/nginx/html/privacy/index.html
COPY terms/index.html /usr/share/nginx/html/terms/index.html
COPY about/index.html /usr/share/nginx/html/about/index.html

EXPOSE 8080
