#!/bin/sh
# Runs the schema tests against a local Postgres (host/port via PGHOST/PGPORT).
set -e
cd "$(dirname "$0")/.."
P="psql -U ${PGUSER:-postgres} -q"
$P -c "drop database if exists saucebox_test" >/dev/null
$P -c "create database saucebox_test" >/dev/null
$P -d saucebox_test -v ON_ERROR_STOP=1 -f tests/shim.sql >/dev/null
$P -d saucebox_test -v ON_ERROR_STOP=1 -f schema.sql >/dev/null 2>&1
$P -d saucebox_test -v ON_ERROR_STOP=1 -f schema.sql >/dev/null 2>&1   # must be safe to run twice
$P -d saucebox_test -v ON_ERROR_STOP=1 -f tests/test_schema.sql 2>&1 | sed 's/^psql:[^:]*:[0-9]*: //'
