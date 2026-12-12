FROM node:24-alpine3.23@sha256:5628fc5dfc8988bba1d56977ef27a39c4d42e3f33f6cf59c207e19e1379c8b35

WORKDIR /usr/src/app/

COPY ./ /usr/src/app/

RUN npm i
