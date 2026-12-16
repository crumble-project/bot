-- A Pi Durable 1.4.0 (SQLite schema 2) file of a bot imported to Axon, rolled back (last export landed but unmarked), then used on Pi again. Generated once by the real library; do not edit.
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
INSERT INTO durable_metadata VALUES(1,'73',35);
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
INSERT INTO record_ids VALUES(35,'entry');
INSERT INTO record_ids VALUES(36,'submission');
INSERT INTO record_ids VALUES(37,'entry');
INSERT INTO record_ids VALUES(38,'submission');
INSERT INTO record_ids VALUES(39,'entry');
INSERT INTO record_ids VALUES(40,'submission');
INSERT INTO record_ids VALUES(41,'entry');
INSERT INTO record_ids VALUES(42,'submission');
INSERT INTO record_ids VALUES(43,'entry');
INSERT INTO record_ids VALUES(44,'submission');
INSERT INTO record_ids VALUES(45,'entry');
INSERT INTO record_ids VALUES(46,'submission');
INSERT INTO record_ids VALUES(47,'entry');
INSERT INTO record_ids VALUES(48,'submission');
INSERT INTO record_ids VALUES(49,'entry');
INSERT INTO record_ids VALUES(50,'submission');
INSERT INTO record_ids VALUES(51,'entry');
INSERT INTO record_ids VALUES(52,'submission');
INSERT INTO record_ids VALUES(53,'entry');
INSERT INTO record_ids VALUES(54,'submission');
INSERT INTO record_ids VALUES(55,'entry');
INSERT INTO record_ids VALUES(56,'submission');
INSERT INTO record_ids VALUES(57,'entry');
INSERT INTO record_ids VALUES(58,'submission');
INSERT INTO record_ids VALUES(59,'entry');
INSERT INTO record_ids VALUES(60,'submission');
INSERT INTO record_ids VALUES(61,'entry');
INSERT INTO record_ids VALUES(62,'submission');
INSERT INTO record_ids VALUES(63,'entry');
INSERT INTO record_ids VALUES(64,'submission');
INSERT INTO record_ids VALUES(65,'entry');
INSERT INTO record_ids VALUES(66,'submission');
INSERT INTO record_ids VALUES(67,'entry');
INSERT INTO record_ids VALUES(68,'submission');
INSERT INTO record_ids VALUES(69,'entry');
INSERT INTO record_ids VALUES(70,'submission');
INSERT INTO record_ids VALUES(71,'entry');
INSERT INTO record_ids VALUES(72,'submission');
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
INSERT INTO entries VALUES(7,1,NULL,2,'{"kind":"crumble.message","data":{"requestId":"r1","text":"hello on Pi"},"model":[{"role":"user","content":"hello on Pi","timestamp":1760000000000}],"id":7,"conversationId":1}');
INSERT INTO entries VALUES(9,1,NULL,3,'{"kind":"pi.assistant","model":[{"role":"assistant","content":[{"type":"text","text":"hi from Pi"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":9,"conversationId":1}');
INSERT INTO entries VALUES(11,1,NULL,4,'{"kind":"crumble.message","data":{"requestId":"a0","text":"axon 0","engine":"axon"},"model":[{"role":"user","content":"axon 0","timestamp":1760000000000}],"id":11,"conversationId":1}');
INSERT INTO entries VALUES(13,1,NULL,5,'{"kind":"crumble.axon-reply","data":{"requestId":"a0","text":"reply 0","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 0"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":13,"conversationId":1}');
INSERT INTO entries VALUES(15,1,NULL,6,'{"kind":"crumble.message","data":{"requestId":"a1","text":"axon 1","engine":"axon"},"model":[{"role":"user","content":"axon 1","timestamp":1760000000000}],"id":15,"conversationId":1}');
INSERT INTO entries VALUES(17,1,NULL,7,'{"kind":"crumble.axon-reply","data":{"requestId":"a1","text":"reply 1","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 1"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":17,"conversationId":1}');
INSERT INTO entries VALUES(19,1,NULL,8,'{"kind":"crumble.message","data":{"requestId":"a2","text":"axon 2","engine":"axon"},"model":[{"role":"user","content":"axon 2","timestamp":1760000000000}],"id":19,"conversationId":1}');
INSERT INTO entries VALUES(21,1,NULL,9,'{"kind":"crumble.axon-reply","data":{"requestId":"a2","text":"reply 2","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 2"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":21,"conversationId":1}');
INSERT INTO entries VALUES(23,1,NULL,10,'{"kind":"crumble.message","data":{"requestId":"a3","text":"axon 3","engine":"axon"},"model":[{"role":"user","content":"axon 3","timestamp":1760000000000}],"id":23,"conversationId":1}');
INSERT INTO entries VALUES(25,1,NULL,11,'{"kind":"crumble.axon-reply","data":{"requestId":"a3","text":"reply 3","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 3"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":25,"conversationId":1}');
INSERT INTO entries VALUES(27,1,NULL,12,'{"kind":"crumble.message","data":{"requestId":"a4","text":"axon 4","engine":"axon"},"model":[{"role":"user","content":"axon 4","timestamp":1760000000000}],"id":27,"conversationId":1}');
INSERT INTO entries VALUES(29,1,NULL,13,'{"kind":"crumble.axon-reply","data":{"requestId":"a4","text":"reply 4","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 4"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":29,"conversationId":1}');
INSERT INTO entries VALUES(31,1,NULL,14,'{"kind":"crumble.message","data":{"requestId":"a5","text":"axon 5","engine":"axon"},"model":[{"role":"user","content":"axon 5","timestamp":1760000000000}],"id":31,"conversationId":1}');
INSERT INTO entries VALUES(33,1,NULL,15,'{"kind":"crumble.axon-reply","data":{"requestId":"a5","text":"reply 5","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 5"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":33,"conversationId":1}');
INSERT INTO entries VALUES(35,1,NULL,16,'{"kind":"crumble.message","data":{"requestId":"a6","text":"axon 6","engine":"axon"},"model":[{"role":"user","content":"axon 6","timestamp":1760000000000}],"id":35,"conversationId":1}');
INSERT INTO entries VALUES(37,1,NULL,17,'{"kind":"crumble.axon-reply","data":{"requestId":"a6","text":"reply 6","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 6"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":37,"conversationId":1}');
INSERT INTO entries VALUES(39,1,NULL,18,'{"kind":"crumble.message","data":{"requestId":"a7","text":"axon 7","engine":"axon"},"model":[{"role":"user","content":"axon 7","timestamp":1760000000000}],"id":39,"conversationId":1}');
INSERT INTO entries VALUES(41,1,NULL,19,'{"kind":"crumble.axon-reply","data":{"requestId":"a7","text":"reply 7","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 7"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":41,"conversationId":1}');
INSERT INTO entries VALUES(43,1,NULL,20,'{"kind":"crumble.message","data":{"requestId":"a8","text":"axon 8","engine":"axon"},"model":[{"role":"user","content":"axon 8","timestamp":1760000000000}],"id":43,"conversationId":1}');
INSERT INTO entries VALUES(45,1,NULL,21,'{"kind":"crumble.axon-reply","data":{"requestId":"a8","text":"reply 8","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 8"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":45,"conversationId":1}');
INSERT INTO entries VALUES(47,1,NULL,22,'{"kind":"crumble.message","data":{"requestId":"a9","text":"axon 9","engine":"axon"},"model":[{"role":"user","content":"axon 9","timestamp":1760000000000}],"id":47,"conversationId":1}');
INSERT INTO entries VALUES(49,1,NULL,23,'{"kind":"crumble.axon-reply","data":{"requestId":"a9","text":"reply 9","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 9"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":49,"conversationId":1}');
INSERT INTO entries VALUES(51,1,NULL,24,'{"kind":"crumble.message","data":{"requestId":"a10","text":"axon 10","engine":"axon"},"model":[{"role":"user","content":"axon 10","timestamp":1760000000000}],"id":51,"conversationId":1}');
INSERT INTO entries VALUES(53,1,NULL,25,'{"kind":"crumble.axon-reply","data":{"requestId":"a10","text":"reply 10","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 10"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":53,"conversationId":1}');
INSERT INTO entries VALUES(55,1,NULL,26,'{"kind":"crumble.message","data":{"requestId":"a11","text":"axon 11","engine":"axon"},"model":[{"role":"user","content":"axon 11","timestamp":1760000000000}],"id":55,"conversationId":1}');
INSERT INTO entries VALUES(57,1,NULL,27,'{"kind":"crumble.axon-reply","data":{"requestId":"a11","text":"reply 11","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"reply 11"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":57,"conversationId":1}');
INSERT INTO entries VALUES(59,1,NULL,28,'{"kind":"crumble.message","data":{"requestId":"a-last","text":"axon last","engine":"axon"},"model":[{"role":"user","content":"axon last","timestamp":1760000000000}],"id":59,"conversationId":1}');
INSERT INTO entries VALUES(61,1,NULL,29,'{"kind":"crumble.axon-reply","data":{"requestId":"a-last","text":"last reply","outcome":"completed","tools":[],"axonEntryIds":[],"timestamp":1760000000000},"model":[{"role":"assistant","content":[{"type":"text","text":"last reply"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":61,"conversationId":1}');
INSERT INTO entries VALUES(63,1,NULL,30,'{"kind":"crumble.message","data":{"requestId":"r2","text":"back on Pi","replyTo":"bot:7"},"model":[{"role":"user","content":"back on Pi","timestamp":1760000000000}],"id":63,"conversationId":1}');
INSERT INTO entries VALUES(65,1,NULL,31,'{"kind":"pi.edit","edits":[{"target":7,"action":"replace","messages":[{"role":"user","content":"hello, edited","timestamp":1760000000000}]}],"id":65,"conversationId":1}');
INSERT INTO entries VALUES(67,1,NULL,32,'{"kind":"pi.assistant","model":[{"role":"assistant","content":[{"type":"text","text":"welcome back"}],"api":"faux","provider":"faux","model":"test","usage":{"input":3,"output":4,"cacheRead":0,"cacheWrite":0,"totalTokens":7,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":1760000000005}],"id":67,"conversationId":1}');
INSERT INTO entries VALUES(69,1,63,33,'{"kind":"pi.compaction","model":[{"role":"user","content":"summary after rollback","timestamp":1760000000000}],"id":69,"conversationId":1,"head":63}');
INSERT INTO entries VALUES(71,1,NULL,34,'{"kind":"crumble.message","data":{"requestId":"r3","text":"newest","replyTo":"bot:63"},"model":[{"role":"user","content":"newest","timestamp":1760000000000}],"id":71,"conversationId":1}');
CREATE TABLE submissions (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			request_id TEXT,
			status TEXT NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO submissions VALUES(8,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":7,"id":8}');
INSERT INTO submissions VALUES(10,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":9,"id":10}');
INSERT INTO submissions VALUES(12,1,'"crumble-export:10"','done','{"conversationId":1,"requestId":"crumble-export:10","type":"write","status":"done","entry":11,"id":12}');
INSERT INTO submissions VALUES(14,1,'"crumble-export:11"','done','{"conversationId":1,"requestId":"crumble-export:11","type":"write","status":"done","entry":13,"id":14}');
INSERT INTO submissions VALUES(16,1,'"crumble-export:12"','done','{"conversationId":1,"requestId":"crumble-export:12","type":"write","status":"done","entry":15,"id":16}');
INSERT INTO submissions VALUES(18,1,'"crumble-export:13"','done','{"conversationId":1,"requestId":"crumble-export:13","type":"write","status":"done","entry":17,"id":18}');
INSERT INTO submissions VALUES(20,1,'"crumble-export:14"','done','{"conversationId":1,"requestId":"crumble-export:14","type":"write","status":"done","entry":19,"id":20}');
INSERT INTO submissions VALUES(22,1,'"crumble-export:15"','done','{"conversationId":1,"requestId":"crumble-export:15","type":"write","status":"done","entry":21,"id":22}');
INSERT INTO submissions VALUES(24,1,'"crumble-export:16"','done','{"conversationId":1,"requestId":"crumble-export:16","type":"write","status":"done","entry":23,"id":24}');
INSERT INTO submissions VALUES(26,1,'"crumble-export:17"','done','{"conversationId":1,"requestId":"crumble-export:17","type":"write","status":"done","entry":25,"id":26}');
INSERT INTO submissions VALUES(28,1,'"crumble-export:18"','done','{"conversationId":1,"requestId":"crumble-export:18","type":"write","status":"done","entry":27,"id":28}');
INSERT INTO submissions VALUES(30,1,'"crumble-export:19"','done','{"conversationId":1,"requestId":"crumble-export:19","type":"write","status":"done","entry":29,"id":30}');
INSERT INTO submissions VALUES(32,1,'"crumble-export:20"','done','{"conversationId":1,"requestId":"crumble-export:20","type":"write","status":"done","entry":31,"id":32}');
INSERT INTO submissions VALUES(34,1,'"crumble-export:21"','done','{"conversationId":1,"requestId":"crumble-export:21","type":"write","status":"done","entry":33,"id":34}');
INSERT INTO submissions VALUES(36,1,'"crumble-export:22"','done','{"conversationId":1,"requestId":"crumble-export:22","type":"write","status":"done","entry":35,"id":36}');
INSERT INTO submissions VALUES(38,1,'"crumble-export:23"','done','{"conversationId":1,"requestId":"crumble-export:23","type":"write","status":"done","entry":37,"id":38}');
INSERT INTO submissions VALUES(40,1,'"crumble-export:24"','done','{"conversationId":1,"requestId":"crumble-export:24","type":"write","status":"done","entry":39,"id":40}');
INSERT INTO submissions VALUES(42,1,'"crumble-export:25"','done','{"conversationId":1,"requestId":"crumble-export:25","type":"write","status":"done","entry":41,"id":42}');
INSERT INTO submissions VALUES(44,1,'"crumble-export:26"','done','{"conversationId":1,"requestId":"crumble-export:26","type":"write","status":"done","entry":43,"id":44}');
INSERT INTO submissions VALUES(46,1,'"crumble-export:27"','done','{"conversationId":1,"requestId":"crumble-export:27","type":"write","status":"done","entry":45,"id":46}');
INSERT INTO submissions VALUES(48,1,'"crumble-export:28"','done','{"conversationId":1,"requestId":"crumble-export:28","type":"write","status":"done","entry":47,"id":48}');
INSERT INTO submissions VALUES(50,1,'"crumble-export:29"','done','{"conversationId":1,"requestId":"crumble-export:29","type":"write","status":"done","entry":49,"id":50}');
INSERT INTO submissions VALUES(52,1,'"crumble-export:30"','done','{"conversationId":1,"requestId":"crumble-export:30","type":"write","status":"done","entry":51,"id":52}');
INSERT INTO submissions VALUES(54,1,'"crumble-export:31"','done','{"conversationId":1,"requestId":"crumble-export:31","type":"write","status":"done","entry":53,"id":54}');
INSERT INTO submissions VALUES(56,1,'"crumble-export:32"','done','{"conversationId":1,"requestId":"crumble-export:32","type":"write","status":"done","entry":55,"id":56}');
INSERT INTO submissions VALUES(58,1,'"crumble-export:33"','done','{"conversationId":1,"requestId":"crumble-export:33","type":"write","status":"done","entry":57,"id":58}');
INSERT INTO submissions VALUES(60,1,'"crumble-export:34"','done','{"conversationId":1,"requestId":"crumble-export:34","type":"write","status":"done","entry":59,"id":60}');
INSERT INTO submissions VALUES(62,1,'"crumble-export:35"','done','{"conversationId":1,"requestId":"crumble-export:35","type":"write","status":"done","entry":61,"id":62}');
INSERT INTO submissions VALUES(64,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":63,"id":64}');
INSERT INTO submissions VALUES(66,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":65,"id":66}');
INSERT INTO submissions VALUES(68,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":67,"id":68}');
INSERT INTO submissions VALUES(70,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":69,"id":70}');
INSERT INTO submissions VALUES(72,1,NULL,'done','{"conversationId":1,"type":"write","status":"done","entry":71,"id":72}');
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
INSERT INTO document_revisions VALUES(5,1,'base',1,'{"sessionId":"01a27f1f-d2df-7320-bec4-ece9aa8aeb4b"}');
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
