FROM ubuntu:26.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends bind9 bind9-utils dnsutils python3-dnspython python3-cryptography && rm -r /var/lib/apt/lists
USER 65534:65534
WORKDIR /tmp
ENTRYPOINT ["python3","-"]
