#!/bin/sh
# Fresh database + fake Supabase server, then the end-to-end UI test.
# Needs: local Postgres (PGHOST/PGPORT), Python 3 + Playwright, Chrome.
set -e
cd "$(dirname "$0")"
P="psql -U ${PGUSER:-postgres} -q"
$P -c "drop database if exists saucebox_test" >/dev/null
$P -c "create database saucebox_test" >/dev/null
$P -d saucebox_test -v ON_ERROR_STOP=1 -f shim.sql >/dev/null
$P -d saucebox_test -v ON_ERROR_STOP=1 -f ../schema.sql >/dev/null 2>&1
python3 fake_supabase.py --www ../../www --port 54321 "$@" & SERVER=$!
trap 'kill $SERVER 2>/dev/null' EXIT
sleep 1
if [ "$1" = "--confirm" ]; then python3 e2e_codes.py; else python3 e2e_accounts.py; fi
