# syntax=docker/dockerfile:1
# The image of a Go service, from the root of the repository:
#   docker build -f services/go.Dockerfile --build-arg SERVICE=account .
FROM golang:1.25.14-alpine AS build
ARG SERVICE
WORKDIR /src
# The workspace of go.work with only the go.mod and go.sum of its modules, so the modules download again only when one of those changes
COPY --parents go.work go.work.sum packages/*/go.* services/*/go.* ./
RUN go mod download
COPY packages/chassis packages/chassis
COPY services/${SERVICE} services/${SERVICE}
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /service ./services/${SERVICE}

# A static binary needs no runtime: distroless has only the certificates, the time zones and the nonroot user
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /service /service
USER nonroot:nonroot
EXPOSE 8080
ENTRYPOINT ["/service"]
