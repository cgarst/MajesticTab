#!/bin/sh
# Starts the server. compose.yml starts the container as root for one reason: the group that may use the graphics card has
# a different number on each computer, so it is read here. The server then runs as MT_USER, with that group and no other.
# A container started as any other user runs the server as that user.
server=/usr/local/libexec/majestictab-server
[ "$(id -u)" = 0 ] || exec "$server" "$@"
user=${MT_USER:-1000:1000}
groups=$(stat -c %g /dev/dri/renderD* /dev/kfd 2>/dev/null | sort -u | paste -sd, -)
if [ -n "$groups" ]; then set -- --groups="$groups" -- "$server" "$@"; else set -- --clear-groups -- "$server" "$@"; fi
exec setpriv --no-new-privs --reuid="${user%%:*}" --regid="${user##*:}" "$@"
