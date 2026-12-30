# One image that describes a whole release: the compose file, the settings it needs, its scripts and the digests of its
# images. Deploying is naming its digest, so a release cannot change after it was tested.
# infra/github/push.sh writes images.env. docker build -f infra/release.Dockerfile infra/release
FROM scratch
COPY . /
