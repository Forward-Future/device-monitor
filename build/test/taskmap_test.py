import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('tasks', Path(__file__).resolve().parents[2]/'agent/taskmap.py')
tasks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tasks)
ONE = '11111111-1111-1111-1111-111111111111'
TWO = '22222222-2222-2222-2222-222222222222'


class TaskMapTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.original = tasks.HOME
        tasks.HOME = self.home
        self.addCleanup(setattr, tasks, 'HOME', self.original)
        for sub in ['.codex', '.claude/sessions', '.t3/userdata']:
            (self.home/sub).mkdir(parents=True)

    def database(self, path, schema):
        db = sqlite3.connect(self.home/path)
        self.addCleanup(db.close)
        db.executescript(schema)
        return db

    def test_same_executable_in_two_threads_and_shared_parent(self):
        db = self.database('.codex/state_5.sqlite', 'CREATE TABLE threads(id,name,title);')
        db.executemany('INSERT INTO threads VALUES (?,?,?)', [(ONE,'Export','secret'), (TWO,None,'secret')])
        db.commit()
        with patch.object(tasks,'codex_id',side_effect={2:ONE,3:TWO}.get):
            found = tasks.resolve({1:(0,'','codex'), 2:(1,'','zsh'), 3:(1,'','zsh'),
                                   4:(2,'','node'), 5:(3,'','node'), 6:(0,'','node')})
        self.assertEqual(set(found), {2,3,4,5})
        self.assertEqual(found[2],found[4])
        self.assertEqual(found[4][1:],['Codex','Export'])
        self.assertEqual(found[5][1:],['Codex','Task 22222222'])
        self.assertNotEqual(found[4][0],found[5][0])

    def test_reused_pid(self):
        (self.home/'.claude/sessions/7.json').write_text(json.dumps(
            dict(pid=7, procStart='yesterday',sessionId=ONE,name='Review')))
        rows = {7:(0,'today','claude'),8:(7,'today','node')}
        self.assertEqual(tasks.resolve(rows),{})
        rows[7]=(0,'yesterday','claude')
        self.assertEqual(tasks.resolve(rows)[8][1:],['Claude Code','Review'])

    def test_t3_strong_unique_only(self):
        db = self.database('.t3/userdata/statev2.sqlite','''
            CREATE TABLE orchestration_v2_projection_threads(thread_id,title,deleted_at);
            CREATE TABLE orchestration_v2_projection_provider_threads(thread_id,provider,payload_json);
            INSERT INTO orchestration_v2_projection_threads VALUES (1,'Build',NULL),(2,'Test',NULL);
        ''')
        def bind(i,provider,sid,strength):
            db.execute('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?,?,?)',
                       (i,provider,json.dumps(dict(nativeThreadRef=dict(nativeId=sid,strength=strength)))))
            db.commit()
        bind(1,'codex',ONE,'strong')
        bind(2,'claudeAgent',TWO,'weak')
        a,b=('codex',ONE),('claudeAgent',TWO)
        names=tasks.labels({a:None,b:'Review'})
        self.assertEqual(names[a],['T3','Build'])
        self.assertEqual(names[b],['Claude Code','Review'])
        bind(2,'codex',ONE,'strong')
        bind(2,'claudeAgent',TWO,'strong')
        names=tasks.labels({a:None,b:'Review'})
        self.assertEqual(names[a][0],'Codex')
        self.assertEqual(names[b],['T3','Test'])


if __name__ == '__main__':
    unittest.main()
