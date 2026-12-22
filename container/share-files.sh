#!/bin/sh
# Shares what the agent made in a folder it works in with the server: what it moves there from a temporary folder keeps
# its group and mode (mktemp's 0600), which can leave the server out. Run as `agent` (server/src/core/engine-user.ts),
# so it only ever changes the agent's own files. Links aren't followed, nor other file systems (the storage folder); ssh refuses
# keys others can read.
#
# Usage: share-files.sh <folder> <group>
PATH=/usr/bin:/bin
find "$1" -xdev \( -name node_modules -o -name .ssh \) -prune -o -user "$(id -un)" \( -type f -o -type d \) \
  \( ! -group "$2" -o -perm -u=r ! -perm -g=r -o -perm -u=w ! -perm -g=w -o -perm -u=x ! -perm -g=x \) \
  -exec chgrp -h "$2" {} + -exec chmod g=u {} +
