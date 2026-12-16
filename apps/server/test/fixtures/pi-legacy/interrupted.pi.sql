-- A Pi Durable 1.4.0 (SQLite schema 2) file closed while a turn ran: input p1 placed with a tool running, input p2 and writes w1 and an unnamed write queued. Generated once by the real library; do not edit.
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
INSERT INTO durable_metadata VALUES(1,'20',14);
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
INSERT INTO record_ids VALUES(11,'task');
INSERT INTO record_ids VALUES(12,'entry');
INSERT INTO record_ids VALUES(13,'entry');
INSERT INTO record_ids VALUES(14,'task');
INSERT INTO record_ids VALUES(15,'submission');
INSERT INTO record_ids VALUES(16,'entry');
INSERT INTO record_ids VALUES(17,'submission');
INSERT INTO record_ids VALUES(18,'entry');
INSERT INTO record_ids VALUES(19,'submission');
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
INSERT INTO entries VALUES(7,1,NULL,2,'{"kind":"crumble.message","data":{"requestId":"r1","text":"earlier"},"model":[{"role":"user","content":"earlier","timestamp":1760000000000}],"id":7,"conversationId":1}');
INSERT INTO entries VALUES(9,1,NULL,3,'{"kind":"crumble.message","data":{"requestId":"p1","text":"start"},"model":[{"role":"user","content":"start","timestamp":1797429121731}],"id":9,"conversationId":1}');
INSERT INTO entries VALUES(12,1,NULL,5,'{"model":[{"role":"system","content":"","toolsAdded":[{"name":"held","description":"Waits","parameters":{"type":"object","properties":{}}}],"timestamp":1797429121734}],"kind":"pi.system","id":12,"conversationId":1,"byTaskId":11}');
INSERT INTO entries VALUES(13,1,NULL,7,'{"model":[{"role":"assistant","content":[{"type":"toolCall","id":"tool:1797429121725:tl1ed3c5ig","name":"held","arguments":{}}],"api":"faux:1797429121724:tmlacc92x4e","provider":"faux","model":"test","usage":{"input":31,"output":2,"cacheRead":0,"cacheWrite":31,"totalTokens":64,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"toolUse","timestamp":1797429121725}],"kind":"pi.assistant","id":13,"conversationId":1,"byTaskId":11}');
INSERT INTO entries VALUES(16,1,NULL,11,'{"kind":"crumble.bot-message","data":{"content":"queued note","communication":{"kind":"message"}},"id":16,"conversationId":1}');
INSERT INTO entries VALUES(18,1,NULL,12,'{"kind":"crumble.note","data":{"n":1},"id":18,"conversationId":1}');
CREATE TABLE submissions (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			request_id TEXT,
			status TEXT NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO submissions VALUES(8,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":7,"id":8}');
INSERT INTO submissions VALUES(10,1,'"p1"','placed','{"conversationId":1,"requestId":"p1","type":"input","status":"placed","entry":9,"id":10}');
INSERT INTO submissions VALUES(15,1,'"p2"','queued','{"conversationId":1,"requestId":"p2","type":"input","status":"queued","id":15}');
INSERT INTO submissions VALUES(17,1,'"w1"','done','{"conversationId":1,"requestId":"w1","type":"write","status":"done","entry":16,"id":17}');
INSERT INTO submissions VALUES(19,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":18,"id":19}');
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
INSERT INTO document_revisions VALUES(3,1,'base',1,'{"items":[]}');
INSERT INTO document_revisions VALUES(5,1,'base',1,'{"sessionId":"01a27f1f-d2c0-7320-bec4-ece66566921c"}');
INSERT INTO document_revisions VALUES(6,1,'base',1,'{"model":{"provider":"faux","modelId":"test"}}');
INSERT INTO document_revisions VALUES(2,7,'base',1,'{"run":{"taskId":11,"inputs":[10]},"tools":[{"callId":"tool:1797429121725:tl1ed3c5ig","name":"held","taskId":14,"status":"pending"}]}');
INSERT INTO document_revisions VALUES(4,7,'base',1,'{"models":{"faux/test":{"input":31,"output":2,"cacheRead":0,"cacheWrite":31,"totalTokens":64,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}}},"tools":{}}');
INSERT INTO document_revisions VALUES(2,9,'delta',1,'[["s",["tools",0,"status"],"running"]]');
INSERT INTO document_revisions VALUES(3,10,'delta',1,'[["p",["items"],0,0,[{"id":15,"mode":"followUp","content":[{"type":"text","text":"queued"},{"type":"image","data":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==","mimeType":"image/png"}],"entry":{"kind":"crumble.message","data":{"requestId":"p2","text":"queued"}}}]]]');
CREATE TABLE IF NOT EXISTS "tasks" (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			kind TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')),
			abort_requested INTEGER NOT NULL CHECK (abort_requested IN (0, 1)),
			background INTEGER NOT NULL CHECK (background IN (0, 1)),
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO tasks VALUES(11,1,'"pi.generation"','waiting',0,0,'{"id":11,"conversationId":1,"kind":"pi.generation","version":1,"input":{},"background":false,"abortRequested":false,"state":{"status":"waiting","checkpoint":{"phase":"tools","assistant":13,"tools":[14],"pending":[]},"on":[14],"policy":"allSettled"},"startedAt":1797429121733}');
INSERT INTO tasks VALUES(14,1,'"pi.tool"','pending',0,0,'{"id":14,"conversationId":1,"kind":"pi.tool","version":2,"input":{"kind":"model","assistant":13,"callId":"tool:1797429121725:tl1ed3c5ig"},"owner":11,"background":false,"abortRequested":false,"state":{"status":"pending","checkpoint":{"phase":"execute","arguments":{},"replay":"unsafe"}},"startedAt":1797429121738}');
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
