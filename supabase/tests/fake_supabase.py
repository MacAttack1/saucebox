"""A tiny stand-in for Supabase's Auth + REST API, backed by a real local Postgres with
schema.sql loaded, so the app's sign-in, sync and family code can be tested end to end
against the real Row Level Security rules. Test tooling only — never deploy this.

  python3 fake_supabase.py --www ../../www --port 54321
"""
import argparse, json, re, subprocess, uuid, os
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs, unquote

PSQL = ['psql', '-h', os.environ.get('PGHOST', '/tmp/pg'), '-p', os.environ.get('PGPORT', '5433'), '-U', 'postgres', '-d', os.environ.get('PGDATABASE', 'saucebox_test'), '-At', '-q', '-v', 'ON_ERROR_STOP=1']
USERS = {}      # email -> {id, password, confirmed}
TOKENS = {}     # access/refresh token -> user id
CODES = {}      # email -> code
CONFIG = {}
KROGER = {}     # uid -> fake connection
FN_LOG = []

def q(v):  # SQL literal via dollar quoting
    v = str(v)
    tag = '$q' + uuid.uuid4().hex[:6] + '$'
    return tag + v + tag

def run_sql(sql, uid=None):
    pre = 'begin;'
    if uid:
        pre += f"set local role authenticated; select set_config('request.jwt.claim.sub', {q(uid)}, true);"
    else:
        pre += 'set local role anon;'
    p = subprocess.run(PSQL + ['-c', pre + sql + ';commit;'], capture_output=True, text=True)
    if p.returncode != 0:
        m = re.search(r'ERROR:\s+(.*)', p.stderr)
        raise PgError(m.group(1).strip() if m else p.stderr.strip())
    out = [l for l in p.stdout.splitlines() if l.strip() and l.strip() not in ('BEGIN', 'COMMIT', 'SET')]
    return out[-1] if out else ''

class PgError(Exception):
    pass

def session_for(uid, email, name=''):
    at, rt = 'at_' + uuid.uuid4().hex, 'rt_' + uuid.uuid4().hex
    TOKENS[at] = uid; TOKENS[rt] = uid
    import time
    return {'access_token': at, 'refresh_token': rt, 'expires_in': 3600, 'expires_at': int(time.time()) + 3600,
            'user': {'id': uid, 'email': email, 'user_metadata': {'name': name}}}

RPC_ARGS = {'create_family': ('p_name', 'text'), 'join_family': ('p_code', 'text'), 'remove_family_member': ('p_user', 'uuid'), 'rename_family': ('p_name', 'text')}

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def send(self, code, body=None, ctype='application/json'):
        data = b'' if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers(); self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Headers', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS')
        self.end_headers()

    def body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return json.loads(self.rfile.read(n) or b'null') if n else None

    def uid(self):
        tok = (self.headers.get('Authorization') or '').replace('Bearer ', '')
        return TOKENS.get(tok)

    def static(self, path):
        if path in ('', '/'): path = '/index.html'
        if path == '/config.js':
            return self.send(200, ('window.SAUCEBOX_CONFIG = ' + json.dumps(CONFIG) + ';').encode(), 'text/javascript')
        f = os.path.normpath(os.path.join(ARGS.www, path.lstrip('/')))
        if not f.startswith(os.path.abspath(ARGS.www)) or not os.path.isfile(f): return self.send(404, {'message': 'not found'})
        ct = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css'}.get(os.path.splitext(f)[1], 'application/octet-stream')
        self.send(200, open(f, 'rb').read(), ct)

    def handle_any(self, method):
        u = urlparse(self.path); path = u.path; qs = parse_qs(u.query)
        try:
            if path.startswith('/auth/v1/'): return self.auth(method, path[9:], qs)
            if path.startswith('/rest/v1/'): return self.rest(method, path[9:], u.query)
            if path.startswith('/functions/v1/'): return self.fn(path[14:])
            if method == 'GET': return self.static(path)
            self.send(404, {'message': 'not found'})
        except PgError as e:
            msg = str(e)
            code = 403 if 'row-level security' in msg or 'permission denied' in msg else 400
            self.send(code, {'message': msg, 'code': 'P0001' if code == 400 else '42501'})

    def auth(self, method, ep, qs):
        b = self.body() or {}
        if ep == 'signup':
            email = b['email'].lower()
            if email in USERS: return self.send(200, {'id': str(uuid.uuid4()), 'email': email})  # obfuscated, like Supabase
            uid = str(uuid.uuid4())
            name = (b.get('data') or {}).get('name', '')
            subprocess.run(PSQL + ['-c', f"insert into auth.users (id, email, raw_user_meta_data) values ({q(uid)}, {q(email)}, {q(json.dumps({'name': name}))}::jsonb)"], check=True, capture_output=True)
            USERS[email] = {'id': uid, 'password': b['password'], 'confirmed': not ARGS.confirm, 'name': name}
            if ARGS.confirm:
                CODES[email] = '123456'
                return self.send(200, {'id': uid, 'email': email, 'confirmation_sent_at': 'now'})
            return self.send(200, session_for(uid, email, name))
        if ep == 'token':
            gt = qs.get('grant_type', [''])[0]
            if gt == 'password':
                u = USERS.get(b.get('email', '').lower())
                if not u or u['password'] != b.get('password'): return self.send(400, {'error_code': 'invalid_credentials', 'msg': 'Invalid login credentials'})
                if not u['confirmed']: return self.send(400, {'error_code': 'email_not_confirmed', 'msg': 'Email not confirmed'})
                return self.send(200, session_for(u['id'], b['email'].lower(), u['name']))
            if gt == 'refresh_token':
                uid = TOKENS.get(b.get('refresh_token'))
                if not uid: return self.send(400, {'error_code': 'refresh_token_not_found', 'msg': 'Invalid Refresh Token'})
                email = next(e for e, u in USERS.items() if u['id'] == uid)
                return self.send(200, session_for(uid, email, USERS[email]['name']))
        if ep == 'verify':
            email = b.get('email', '').lower()
            if CODES.get(email) != b.get('token'): return self.send(403, {'error_code': 'otp_expired', 'msg': 'Token has expired or is invalid'})
            USERS[email]['confirmed'] = True
            return self.send(200, session_for(USERS[email]['id'], email, USERS[email]['name']))
        if ep in ('resend', 'recover'):
            CODES[b.get('email', '').lower()] = '123456'; return self.send(200, {})
        if ep == 'user' and method == 'PUT':
            uid = self.uid(); email = next(e for e, u in USERS.items() if u['id'] == uid)
            USERS[email]['password'] = b['password']; return self.send(200, {'id': uid})
        if ep == 'logout': return self.send(204)
        self.send(404, {'msg': 'unknown auth endpoint'})

    def rest(self, method, ep, query):
        uid = self.uid()
        if not uid: return self.send(401, {'message': 'JWT required'})
        params = dict(p.split('=', 1) for p in query.split('&') if '=' in p) if query else {}
        if ep.startswith('rpc/'):
            fn = ep[4:]
            if not re.match(r'^[a-z_]+$', fn): return self.send(404, {})
            b = self.body() or {}
            args = ''
            if fn in RPC_ARGS:
                name, typ = RPC_ARGS[fn]; args = f"{name} => {q(b.get(name, ''))}::{typ}"
            out = run_sql(f"select coalesce(to_jsonb(public.{fn}({args}))::text, 'null')", uid)
            return self.send(200, json.loads(out or 'null'))
        if ep == 'recipes':
            if method == 'GET':
                limit = int(params.get('limit', 1000)); offset = int(params.get('offset', 0))
                out = run_sql(f"select coalesce(jsonb_agg(t),'[]'::jsonb)::text from (select id, owner_id, family_id, data, updated_at from public.recipes order by id limit {limit} offset {offset}) t", uid)
                return self.send(200, json.loads(out))
            if method == 'POST':
                rows = self.body()
                run_sql(f"insert into public.recipes (id, owner_id, family_id, data) select x.id, x.owner_id, x.family_id, x.data from json_to_recordset({q(json.dumps(rows))}::json) as x(id text, owner_id uuid, family_id uuid, data jsonb) on conflict (id) do update set owner_id = excluded.owner_id, family_id = excluded.family_id, data = excluded.data", uid)
                return self.send(201)
            if method == 'DELETE':
                ids = unquote(params.get('id', ''))
                m = re.match(r'^in\.\((.*)\)$', ids)
                lst = [i for i in m.group(1).split(',') if i] if m else []
                if lst: run_sql(f"delete from public.recipes where id = any(array[{','.join(q(i) for i in lst)}])", uid)
                return self.send(204)
        if ep == 'user_data':
            if method == 'GET':
                out = run_sql("select coalesce(jsonb_agg(t),'[]'::jsonb)::text from (select grocery, plan, settings, pantry, updated_at from public.user_data) t", uid)
                return self.send(200, json.loads(out))
            if method == 'POST':
                r = self.body()[0]
                out = run_sql(f"insert into public.user_data (user_id, grocery, plan, settings, pantry) values ({q(uid)}, {q(json.dumps(r['grocery']))}::jsonb, {q(json.dumps(r['plan']))}::jsonb, {q(json.dumps(r['settings']))}::jsonb, {q(json.dumps(r.get('pantry', [])))}::jsonb) on conflict (user_id) do update set grocery = excluded.grocery, plan = excluded.plan, settings = excluded.settings, pantry = excluded.pantry returning jsonb_build_array(jsonb_build_object('updated_at', updated_at))::text", uid)
                return self.send(201, json.loads(out))
        if ep == 'profiles':
            target = params.get('id', '').replace('eq.', '')
            if method == 'GET':
                out = run_sql(f"select coalesce(jsonb_agg(t),'[]'::jsonb)::text from (select id, display_name, plan, plan_expires_at, plan_source from public.profiles where id = {q(target)}::uuid) t", uid)
                return self.send(200, json.loads(out))
            if method == 'PATCH':
                b = self.body()
                run_sql(f"update public.profiles set display_name = {q(b['display_name'])} where id = {q(target)}::uuid", uid)
                return self.send(204)
        self.send(404, {'message': 'unknown endpoint ' + ep})

    def fn(self, name):
        # stand-ins for the kroger / instacart server functions (their real logic is tested in stores.test.mjs)
        b = self.body() or {}
        tok = (self.headers.get('Authorization') or '').replace('Bearer ', '')
        if name == 'instacart':
            FN_LOG.append(('instacart', b))
            return self.send(200, {'url': 'https://www.instacart.com/store/shopping_lists/test'})
        if name == 'kroger':
            uid = TOKENS.get(tok)
            if not uid: return self.send(401, {'error': 'sign_in_required'})
            c = KROGER.setdefault(uid, {})
            a = b.get('action')
            FN_LOG.append(('kroger', b))
            if a == 'status': return self.send(200, {'connected': c.get('connected', False), 'locationId': c.get('loc'), 'locationName': c.get('locName')})
            if a == 'start': c['connected'] = True; return self.send(200, {'url': 'https://api.kroger.com/v1/connect/oauth2/authorize?state=x'})
            if a == 'locations': return self.send(200, {'locations': [{'id': '01400943', 'name': 'Kroger Main St', 'address': '1 Main St, Dallas'}]})
            if a == 'setLocation': c['loc'] = b.get('locationId') or None; c['locName'] = b.get('name'); return self.send(200, {'ok': True})
            if a == 'add':
                items = b.get('items', [])
                return self.send(200, {'added': [{'name': i['name'], 'product': 'Kroger ' + i['name'], 'quantity': 1} for i in items if i['name'] != 'saffron'], 'notFound': [i['name'] for i in items if i['name'] == 'saffron'], 'cartUrl': 'https://www.kroger.com/cart'})
            if a == 'disconnect': KROGER.pop(uid, None); return self.send(200, {'ok': True})
        self.send(404, {'error': 'unknown function'})

    def do_GET(self): self.handle_any('GET')
    def do_POST(self): self.handle_any('POST')
    def do_PATCH(self): self.handle_any('PATCH')
    def do_PUT(self): self.handle_any('PUT')
    def do_DELETE(self): self.handle_any('DELETE')

if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--www', required=True); ap.add_argument('--port', type=int, default=54321)
    ap.add_argument('--confirm', action='store_true', help='require email codes on sign-up')
    ARGS = ap.parse_args(); ARGS.www = os.path.abspath(ARGS.www)
    CONFIG.update({'supabaseUrl': f'http://127.0.0.1:{ARGS.port}', 'supabaseAnonKey': 'test-anon-key', 'payments': {}, 'stores': {'kroger': True, 'instacart': True}})
    ThreadingHTTPServer(('127.0.0.1', ARGS.port), H).serve_forever()
