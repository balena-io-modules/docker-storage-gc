FROM node:26-alpine3.23@sha256:b8c56f4bf34a261b6f580d6b0bc56cee3bd0271208a8457935d47d5778b411cc

WORKDIR /usr/src/app/

COPY ./ /usr/src/app/

RUN npm i
