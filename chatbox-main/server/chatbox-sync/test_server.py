import base64
import concurrent.futures
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from server import Store, SyncServer


class SyncTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.temp.name) / 'test.sqlite3')
        self.server = SyncServer(('127.0.0.1', 0), self.store)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f'http://127.0.0.1:{self.server.server_port}'
        self.token = 'a' * 64
        self.value = 'v1.' + base64.b64encode(b'opaque ciphertext' * 3).decode()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.temp.cleanup()

    def request(self, path, method='GET', body=None, token=None):
        headers = {'Authorization': f'Bearer {token or self.token}', 'Content-Type': 'application/json'}
        req = urllib.request.Request(self.url + path, method=method, headers=headers,
                                     data=None if body is None else json.dumps(body).encode())
        try:
            response = urllib.request.urlopen(req, timeout=5)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)

    def test_auth_namespace_and_health(self):
        self.assertEqual(self.request('/health')[0], 200)
        self.assertEqual(self.request('/v1/vault', token='invalid')[0], 401)
        self.assertEqual(self.request('/v1/vault')[0], 404)
        self.assertEqual(self.request('/v1/vault', 'POST')[0], 201)
        self.assertEqual(self.request('/v1/vault', 'POST')[0], 200)
        self.assertEqual(self.request('/v1/vault', token='b' * 64)[0], 404)
        self.assertEqual(self.request('/v1/changes?cursor=0', token='b' * 64)[0], 404)

    def test_cas_deletion_and_persistence(self):
        self.request('/v1/vault', 'POST')
        status, data = self.request('/v1/records/chat', 'PUT', {'baseRevision': 0, 'value': self.value})
        self.assertEqual(status, 200)
        revision = data['revision']
        self.assertEqual(self.request('/v1/records/chat', 'PUT', {'baseRevision': 0, 'value': None})[0], 409)
        status, page = self.request('/v1/changes?cursor=0')
        self.assertEqual(page['records'][0]['value'], self.value)
        status, deleted = self.request('/v1/records/chat', 'PUT', {'baseRevision': revision, 'value': None})
        self.assertEqual(status, 200)
        self.assertGreater(deleted['revision'], revision)
        _, page = self.request(f'/v1/changes?cursor={revision}')
        self.assertIsNone(page['records'][0]['value'])
        reopened = Store(self.store.path)
        self.assertEqual(reopened.changes(next(iter(self._vaults())), 0)['records'], page['records'])

    def _vaults(self):
        with self.store.connect() as db:
            return [row[0] for row in db.execute('SELECT id FROM vaults')]

    def test_concurrent_writers_cannot_overwrite_each_other(self):
        self.request('/v1/vault', 'POST')
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.request('/v1/records/chat', 'PUT',
                               {'baseRevision': 0, 'value': self.value})[0], range(2)))
        self.assertEqual(sorted(results), [200, 409])

    def test_validation_and_cors(self):
        self.request('/v1/vault', 'POST')
        for revision, value in [(True, self.value), (-1, self.value), (0, 'plaintext'), (0, 'v1.bad')]:
            self.assertEqual(self.request('/v1/records/chat', 'PUT', {'baseRevision': revision, 'value': value})[0], 400)
        self.assertEqual(self.request('/v1/records/../secret', 'PUT', {'baseRevision': 0, 'value': None})[0], 400)
        self.assertEqual(self.request('/v1/changes?cursor=-1')[0], 400)
        self.assertEqual(self.request('/v1/vault', 'OPTIONS')[0], 200)

    def test_metadata_does_not_download_chat_bodies_and_get_is_scoped(self):
        self.request('/v1/vault', 'POST')
        _, ack = self.request('/v1/records/chat', 'PUT', {'baseRevision': 0, 'value': self.value})
        self.assertEqual(self.request('/v1/head')[1], {'revision': ack['revision']})
        _, index = self.request('/v1/changes?cursor=0&metadata=1')
        self.assertEqual(index['records'], [{'id': 'chat', 'revision': ack['revision']}])
        self.assertNotIn(self.value, json.dumps(index))
        self.assertEqual(self.request('/v1/records/chat')[1]['value'], self.value)
        other = 'b' * 64
        self.request('/v1/vault', 'POST', token=other)
        self.assertEqual(self.request('/v1/records/chat', token=other)[0], 404)
        self.assertEqual(self.request('/v1/head', token=other)[1], {'revision': 0})

    def test_notification_waits_until_a_write_and_returns_only_a_revision(self):
        self.request('/v1/vault', 'POST')
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            waiting = pool.submit(self.request, '/v1/watch?revision=0')
            # The request may arrive either side of the commit; neither may lose it.
            _, ack = self.request('/v1/records/chat', 'PUT', {'baseRevision': 0, 'value': self.value})
            self.assertEqual(waiting.result(timeout=5), (200, {'revision': ack['revision']}))
        self.assertEqual(self.request('/v1/watch?revision=0')[1], {'revision': ack['revision']})
        self.assertEqual(self.request('/v1/watch?revision=-1')[0], 400)


if __name__ == '__main__':
    unittest.main()
