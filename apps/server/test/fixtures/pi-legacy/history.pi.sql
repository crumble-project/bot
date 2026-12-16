-- A Pi Durable 1.4.0 (SQLite schema 2) file of a bot that only ran on Pi. Generated once by the real library; do not edit.
PRAGMA user_version = 0;
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE durable_schema (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			version INTEGER NOT NULL CHECK (version >= 0)
		) STRICT;
INSERT INTO durable_schema VALUES(1,2);
CREATE TABLE durable_metadata (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			next_id TEXT NOT NULL,
			next_seq INTEGER NOT NULL
		) STRICT;
INSERT INTO durable_metadata VALUES(1,'35',16);
CREATE TABLE record_ids (
			id INTEGER PRIMARY KEY,
			record_type TEXT NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document'))
		) STRICT;
INSERT INTO record_ids VALUES(1,'conversation');
INSERT INTO record_ids VALUES(2,'document');
INSERT INTO record_ids VALUES(3,'document');
INSERT INTO record_ids VALUES(4,'document');
INSERT INTO record_ids VALUES(5,'document');
INSERT INTO record_ids VALUES(6,'document');
INSERT INTO record_ids VALUES(7,'entry');
INSERT INTO record_ids VALUES(8,'submission');
INSERT INTO record_ids VALUES(9,'entry');
INSERT INTO record_ids VALUES(10,'submission');
INSERT INTO record_ids VALUES(11,'entry');
INSERT INTO record_ids VALUES(12,'submission');
INSERT INTO record_ids VALUES(13,'entry');
INSERT INTO record_ids VALUES(14,'submission');
INSERT INTO record_ids VALUES(15,'entry');
INSERT INTO record_ids VALUES(16,'submission');
INSERT INTO record_ids VALUES(17,'entry');
INSERT INTO record_ids VALUES(18,'submission');
INSERT INTO record_ids VALUES(19,'entry');
INSERT INTO record_ids VALUES(20,'submission');
INSERT INTO record_ids VALUES(21,'entry');
INSERT INTO record_ids VALUES(22,'submission');
INSERT INTO record_ids VALUES(23,'entry');
INSERT INTO record_ids VALUES(24,'submission');
INSERT INTO record_ids VALUES(25,'entry');
INSERT INTO record_ids VALUES(26,'submission');
INSERT INTO record_ids VALUES(27,'entry');
INSERT INTO record_ids VALUES(28,'submission');
INSERT INTO record_ids VALUES(29,'entry');
INSERT INTO record_ids VALUES(30,'submission');
INSERT INTO record_ids VALUES(31,'entry');
INSERT INTO record_ids VALUES(32,'submission');
INSERT INTO record_ids VALUES(33,'entry');
INSERT INTO record_ids VALUES(34,'submission');
CREATE TABLE conversations (
			id INTEGER PRIMARY KEY,
			owner_conversation_id INTEGER,
			owner_task_id INTEGER,
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO conversations VALUES(1,NULL,NULL,'{"id":1}');
CREATE TABLE entries (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			head INTEGER,
			commit_seq INTEGER NOT NULL,
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO entries VALUES(7,1,NULL,2,'{"kind":"pi.system","model":[{"role":"system","content":"You are a bot.","timestamp":1760000000000}],"id":7,"conversationId":1}');
INSERT INTO entries VALUES(9,1,NULL,3,'{"kind":"crumble.message","data":{"requestId":"r1","text":"What is this?","files":[{"id":"0d6c1c49-6bd0-4a1d-9d0a-6a0c4bd0b001","name":"cat.png","mimeType":"image/png","size":68}],"origin":{"kind":"web","name":"Ada"}},"model":[{"role":"user","content":[{"type":"text","text":"What is this?"},{"type":"image","data":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==","mimeType":"image/png"}],"timestamp":1760000000000}],"id":9,"conversationId":1}');
INSERT INTO entries VALUES(11,1,NULL,4,'{"kind":"crumble.message","data":{"requestId":"r0","text":"old upload","attachments":[{"name":"a.pdf","mimeType":"application/pdf","size":10,"kind":"document"}]},"model":[{"role":"user","content":"old upload","timestamp":1760000000000}],"id":11,"conversationId":1}');
INSERT INTO entries VALUES(13,1,NULL,5,'{"kind":"pi.assistant","model":[{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"lookup","arguments":{"q":"c1"}},{"type":"toolCall","id":"c2","name":"lookup","arguments":{"q":"c2"}}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"toolUse","timestamp":1760000000007}],"id":13,"conversationId":1}');
INSERT INTO entries VALUES(15,1,NULL,6,'{"kind":"pi.tool-result","model":[{"role":"toolResult","toolCallId":"c2","toolName":"lookup","content":[{"type":"text","text":"result c2"}],"isError":false,"timestamp":1760000000009},{"role":"toolResult","toolCallId":"c1","toolName":"lookup","content":[{"type":"text","text":"result c1"}],"isError":false,"timestamp":1760000000009}],"id":15,"conversationId":1}');
INSERT INTO entries VALUES(17,1,NULL,7,'{"kind":"pi.assistant","model":[{"role":"assistant","content":[{"type":"text","text":"A cat."}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":17,"conversationId":1}');
INSERT INTO entries VALUES(19,1,NULL,8,'{"kind":"crumble.message","data":{"requestId":"r2","text":"Thanks","replyTo":"bot:9"},"model":[{"role":"user","content":"Thanks","timestamp":1760000000000}],"id":19,"conversationId":1}');
INSERT INTO entries VALUES(21,1,NULL,9,'{"kind":"crumble.message","data":{"requestId":"r3","text":"omit me"},"model":[{"role":"user","content":"omit me","timestamp":1760000000000}],"id":21,"conversationId":1}');
INSERT INTO entries VALUES(23,1,NULL,10,'{"kind":"crumble.message","data":{"requestId":"r4","text":"replace me"},"model":[{"role":"user","content":"replace me","timestamp":1760000000000}],"id":23,"conversationId":1}');
INSERT INTO entries VALUES(25,1,NULL,11,'{"kind":"pi.assistant","model":[{"role":"assistant","content":[{"type":"text","text":"failed"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"error","timestamp":1760000000005}],"id":25,"conversationId":1}');
INSERT INTO entries VALUES(27,1,NULL,12,'{"kind":"pi.edit","edits":[{"target":21,"action":"omit"},{"target":23,"action":"replace","messages":[{"role":"user","content":"replaced","timestamp":1760000000000}]}],"id":27,"conversationId":1}');
INSERT INTO entries VALUES(29,1,13,13,'{"kind":"pi.compaction","model":[{"role":"user","content":"Summary of earlier chat","timestamp":1760000000000}],"id":29,"conversationId":1,"head":13}');
INSERT INTO entries VALUES(31,1,NULL,14,'{"kind":"crumble.bot-message","data":{"content":"hi from other bot","communication":{"kind":"message"}},"id":31,"conversationId":1}');
INSERT INTO entries VALUES(33,1,NULL,15,'{"kind":"crumble.message","data":{"requestId":"r5","text":"after compaction"},"model":[{"role":"user","content":"after compaction","timestamp":1760000000000}],"id":33,"conversationId":1}');
CREATE TABLE submissions (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			request_id TEXT,
			status TEXT NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO submissions VALUES(8,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":7,"id":8}');
INSERT INTO submissions VALUES(10,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":9,"id":10}');
INSERT INTO submissions VALUES(12,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":11,"id":12}');
INSERT INTO submissions VALUES(14,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":13,"id":14}');
INSERT INTO submissions VALUES(16,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":15,"id":16}');
INSERT INTO submissions VALUES(18,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":17,"id":18}');
INSERT INTO submissions VALUES(20,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":19,"id":20}');
INSERT INTO submissions VALUES(22,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":21,"id":22}');
INSERT INTO submissions VALUES(24,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":23,"id":24}');
INSERT INTO submissions VALUES(26,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":25,"id":26}');
INSERT INTO submissions VALUES(28,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":27,"id":28}');
INSERT INTO submissions VALUES(30,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":29,"id":30}');
INSERT INTO submissions VALUES(32,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":31,"id":32}');
INSERT INTO submissions VALUES(34,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":33,"id":34}');
CREATE TABLE documents (
			id INTEGER PRIMARY KEY,
			kind TEXT NOT NULL,
			family INTEGER NOT NULL CHECK (family IN (0, 1)),
			key_value TEXT NOT NULL,
			scope_kind TEXT NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
			owner_id INTEGER NOT NULL,
			created_at INTEGER NOT NULL,
			retired_at INTEGER,
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO documents VALUES(2,'"pi.live"',0,'""','conversation',1,1,NULL,'{"id":2,"kind":"pi.live","scope":{"kind":"conversation","conversationId":1},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(3,'"pi.inbox"',0,'""','conversation',1,1,NULL,'{"id":3,"kind":"pi.inbox","scope":{"kind":"conversation","conversationId":1},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(4,'"pi.usage"',0,'""','conversation',1,1,NULL,'{"id":4,"kind":"pi.usage","scope":{"kind":"conversation","conversationId":1},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(5,'"pi.provider"',0,'""','conversation',1,1,NULL,'{"id":5,"kind":"pi.provider","scope":{"kind":"conversation","conversationId":1},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(6,'"pi.agent"',0,'""','conversation',1,1,NULL,'{"id":6,"kind":"pi.agent","scope":{"kind":"conversation","conversationId":1},"history":"rewindable","fork":"asOf","createdAt":1}');
CREATE TABLE document_revisions (
			document_id INTEGER NOT NULL,
			seq INTEGER NOT NULL,
			kind TEXT NOT NULL CHECK (kind IN ('base', 'delta')),
			version INTEGER NOT NULL,
			content TEXT NOT NULL CHECK (json_valid(content)),
			PRIMARY KEY (document_id, seq)
		) STRICT;
INSERT INTO document_revisions VALUES(2,1,'base',1,'{}');
INSERT INTO document_revisions VALUES(3,1,'base',1,'{"items":[]}');
INSERT INTO document_revisions VALUES(4,1,'base',1,'{"models":{},"tools":{}}');
INSERT INTO document_revisions VALUES(5,1,'base',1,'{"sessionId":"01a27f1f-d2a7-7320-bec4-ece4d3e4fed5"}');
INSERT INTO document_revisions VALUES(6,1,'base',1,'{}');
CREATE TABLE IF NOT EXISTS "tasks" (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			kind TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')),
			abort_requested INTEGER NOT NULL CHECK (abort_requested IN (0, 1)),
			background INTEGER NOT NULL CHECK (background IN (0, 1)),
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
CREATE INDEX conversations_by_owner_conversation ON conversations (owner_conversation_id, id);
CREATE INDEX conversations_by_owner_task ON conversations (owner_task_id, id);
CREATE INDEX entries_by_conversation ON entries (conversation_id, id DESC);
CREATE INDEX entry_heads_by_conversation ON entries (conversation_id, id DESC) WHERE head IS NOT NULL;
CREATE INDEX submissions_by_request ON submissions (conversation_id, request_id);
CREATE INDEX submissions_by_conversation ON submissions (conversation_id, id);
CREATE INDEX submissions_by_status ON submissions (status, id);
CREATE INDEX documents_by_address
			ON documents (kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at);
CREATE INDEX documents_by_scope ON documents (scope_kind, owner_id, id);
CREATE INDEX documents_by_scope_kind ON documents (scope_kind, owner_id, kind, id);
CREATE INDEX document_revisions_by_kind ON document_revisions (document_id, kind, seq DESC);
CREATE INDEX tasks_by_status ON tasks (status, id);
CREATE INDEX tasks_by_conversation ON tasks (conversation_id, id);
CREATE INDEX tasks_by_kind ON tasks (kind, id);
CREATE INDEX tasks_by_abort_requested ON tasks (abort_requested, id);
CREATE INDEX tasks_by_background ON tasks (background, id);
COMMIT;
