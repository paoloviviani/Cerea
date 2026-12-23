ENV_LOCAL_PATH=/app/.env.local

if test -z "${DOTENV_LOCAL}" ; then
    if ! test -f "${ENV_LOCAL_PATH}" ; then
        echo "DOTENV_LOCAL was not found in the ENV variables and .env.local is not set using a bind volume. Make sure to set environment variables properly. "
    fi;
else
    echo "DOTENV_LOCAL was found in the ENV variables. Creating .env.local file."
    cat <<< "$DOTENV_LOCAL" > ${ENV_LOCAL_PATH}
fi;

if [ "$INCLUDE_DB" = "true" ] ; then
    echo "Starting local MongoDB instance"
    nohup mongod &
fi;

export PUBLIC_VERSION=$(node -p "require('./package.json').version")

# The shell is the container's first process: a stop signal reaches only it, so it hands the signal
# to the server and waits for it to end. (Not `exec`: as the first process, dotenv would report a
# server killed by a signal, for example out of memory, as a clean exit.) Ctrl-C in a terminal
# reaches the server directly.
dotenv -e /app/.env -c -- node --dns-result-order=ipv4first /app/server.js &
server=$!
trap 'kill -TERM "$server" 2>/dev/null' TERM
# A signal interrupts `wait`, so wait again until the server is gone; its exit code is the last answer.
while kill -0 "$server" 2>/dev/null; do wait "$server"; done
wait "$server"
exit $?
