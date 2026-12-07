import { describe,it,expect,vi } from 'vitest';
import { collaborationRpc } from './collaboration.js';
import { roomManager,type PeerState } from './room-manager.js';
function setup(){const room=roomManager.getOrCreateRoom(`collab-${crypto.randomUUID()}`); room.settings.allowScreenShare=true; const a={readyState:1,send:vi.fn()},b={readyState:1,send:vi.fn()};for(const [id,ws,role] of [['host',a,'host'],['member',b,'member']] as const)room.peers.set(id,{id,ws,role,displayName:id} as unknown as PeerState);const rpc=(id:string,method:string,params:any={})=>collaborationRpc(id==='host'?a:b,room.id,id,method,params) as any;return {room,a,b,rpc};}
describe('room collaboration',()=>{
 it('enforces active membership, host actions and late-join state',()=>{const {room,rpc}=setup();expect(()=>collaborationRpc({},room.id,'member','getCollaborationState',{})).toThrow('Not joined');expect(()=>rpc('member','collaborationAction',{type:'poll:create',question:'Ready?',options:['Yes','No']})).toThrow('Host');let state=rpc('host','collaborationAction',{type:'poll:create',question:'Ready?',options:['Yes','No']});const id=state.polls[0].id;rpc('member','collaborationAction',{type:'poll:vote',id,option:0});state=rpc('member','collaborationAction',{type:'poll:vote',id,option:1});expect(Object.values(state.polls[0].votes)).toEqual([1]);expect(rpc('host','getCollaborationState').revision).toBe(3);rpc('host','collaborationAction',{type:'poll:close',id});expect(()=>rpc('member','collaborationAction',{type:'poll:vote',id,option:0})).toThrow('unavailable');});
 it('prevents lost notes and unauthorised stroke deletion',()=>{const {rpc}=setup();rpc('member','collaborationAction',{type:'notes:update',text:'Agreed',version:0});expect(()=>rpc('host','collaborationAction',{type:'notes:update',text:'Stale',version:0})).toThrow('Notes changed');const state=rpc('host','collaborationAction',{type:'stroke:add',points:[{x:0,y:0},{x:1,y:1}],color:'#006d77',width:3});expect(()=>rpc('member','collaborationAction',{type:'stroke:undo',id:state.strokes[0].id})).toThrow('Host');expect(()=>rpc('member','collaborationAction',{type:'stroke:add',points:[{x:2,y:0},{x:0,y:1}],color:'#006d77',width:3})).toThrow();});
 it('shares colored sticky notes within the room and protects concurrent edits', () => {
  const {rpc,a}=setup();
  const action={type:'sticky:add',text:'  Test an idea  ',color:'yellow'};
  expect(()=>rpc('member','collaborationAction',{...action,color:'unknown'})).toThrow();
  const {id}=rpc('member','collaborationAction',action).stickyNotes[0];
  const note={id,authorId:'member',authorName:'member',text:'Test an idea',color:'yellow',version:0};
  expect(rpc('host','getCollaborationState').stickyNotes).toEqual([note]);
  expect(JSON.parse(a.send.mock.lastCall![0]).params.stickyNotes).toEqual([note]);
  expect(setup().rpc('host','getCollaborationState').stickyNotes).toEqual([]);
  const hostNote=rpc('host','collaborationAction',action).stickyNotes[1];
  expect(()=>rpc('member','collaborationAction',{type:'sticky:remove',id:hostNote.id,version:0})).toThrow('Host');
  rpc('member','collaborationAction',{type:'sticky:update',id,version:0,text:'Updated',color:'blue'});
  expect(()=>rpc('host','collaborationAction',{type:'sticky:remove',id,version:0})).toThrow('changed');
  expect(rpc('host','getCollaborationState').stickyNotes[0]).toMatchObject({text:'Updated',color:'blue',version:1});
  expect(rpc('host','collaborationAction',{type:'sticky:remove',id,version:1}).stickyNotes).toEqual([hostNote]);
 });
 it('stores only sealed files, restricts removal and rejects cross-room ciphertext', () => {
  const {rpc,room}=setup();
  room.settings.e2eeRequired=true;
  for(const peer of room.peers.values())peer.e2eeKeyBundle={peerId:peer.id,kemPublicKey:'kem',signingPublicKey:peer.id,signature:'sig'};
  const file={version:1,room:room.id,senderPeerId:'host',fileId:crypto.randomUUID(),revision:1,noteVersion:1,
   epoch:Buffer.alloc(32,1).toString('base64'),nonce:Buffer.alloc(12,2).toString('base64'),
   ciphertext:Buffer.alloc(32,3).toString('base64'),signature:Buffer.alloc(4627,4).toString('base64')};
  expect(()=>rpc('host','putEncryptedFile',{...file,name:'secret.txt'})).toThrow();
  expect(()=>rpc('host','putEncryptedFile',{...file,room:'different-room'})).toThrow('room');
  expect(()=>rpc('member','putEncryptedFile',{...file,senderPeerId:'member'})).toThrow('permission');
  expect(rpc('host','putEncryptedFile',file)).toBe(true);
  expect(rpc('member','getEncryptedFiles')).toEqual([{encrypted:file,signingPublicKey:'host',authorId:'host',authorName:'host',authorSigningKey:'host'}]);
  expect(()=>rpc('member','removeEncryptedFile',{id:file.fileId})).toThrow('Host');
  expect(()=>rpc('member','putEncryptedFile',{...file,senderPeerId:'member',revision:2})).toThrow('revision');
  rpc('host','removeEncryptedFile',{id:file.fileId});
  expect(rpc('member','getEncryptedFiles')).toEqual([]);
 });
 it('keeps attachment bytes out of snapshots and rejects unsafe/oversized files',()=>{const {rpc,room}=setup();expect(()=>rpc('member','collaborationAction',{type:'file:add',name:'notes.txt',mime:'text/plain',data:'SGVsbG8='})).toThrow('permission');room.settings.allowFileShare=true;const state=rpc('member','collaborationAction',{type:'file:add',name:'notes.txt',mime:'text/plain',data:Buffer.from('Hello').toString('base64')});expect(state.files[0].data).toBeUndefined();expect(rpc('host','getCollaborationFile',{id:state.files[0].id}).data).toBe(Buffer.from('Hello').toString('base64'));expect(()=>rpc('member','collaborationAction',{type:'file:add',name:'fake.png',mime:'image/png',data:Buffer.from('not png').toString('base64')})).toThrow('format');expect(()=>rpc('member','collaborationAction',{type:'file:add',name:'x.txt',mime:'text/plain',data:Buffer.from('<script>alert(1)</script>').toString('base64')})).toThrow('format');expect(()=>rpc('member','collaborationAction',{type:'file:add',name:'big.txt',mime:'text/plain',data:Buffer.alloc(32769,65).toString('base64')})).toThrow();});
 it('deduplicates question votes and separates rooms',()=>{const {rpc}=setup();let state=rpc('member','collaborationAction',{type:'question:ask',text:'When?'});const id=state.questions[0].id;rpc('member','collaborationAction',{type:'question:vote',id});state=rpc('member','collaborationAction',{type:'question:vote',id});expect(state.questions[0].voters).toEqual(['member']);expect(()=>rpc('member','collaborationAction',{type:'question:answer',id,answer:'Now'})).toThrow('Host');expect(setup().rpc('host','getCollaborationState').questions).toEqual([]);});
 it('hides poll results from participants until allowed, and never broadcasts them',()=>{
  const {rpc,b}=setup();
  let state=rpc('host','collaborationAction',{type:'poll:create',question:'Budget?',options:['A','B'],results:'afterClose'});const id=state.polls[0].id;
  rpc('host','collaborationAction',{type:'poll:vote',id,option:0});
  let mine=rpc('member','collaborationAction',{type:'poll:vote',id,option:1});
  expect(mine.polls[0].resultsHidden).toBe(true);expect(mine.polls[0].votes).toEqual({member:1});expect(mine.polls[0].total).toBe(2);
  const pushed=b.send.mock.calls.map((call:any[])=>JSON.parse(call[0])).filter((m:any)=>m.method==='collaborationUpdated').pop();
  expect(pushed.params.polls[0].votes).not.toHaveProperty('host');
  expect(rpc('host','getCollaborationState').polls[0].votes).toEqual({host:0,member:1});
  rpc('host','collaborationAction',{type:'poll:close',id});
  expect(rpc('member','getCollaborationState').polls[0].resultsHidden).toBe(false);
  state=rpc('host','collaborationAction',{type:'poll:create',question:'Private?',options:['Yes','No'],results:'hosts'});
  const hidden=state.polls[1].id;rpc('host','collaborationAction',{type:'poll:close',id:hidden});
  expect(rpc('member','getCollaborationState').polls[1].resultsHidden).toBe(true);
  expect(()=>rpc('member','collaborationAction',{type:'poll:publish',id:hidden})).toThrow('Host');
  rpc('host','collaborationAction',{type:'poll:publish',id:hidden});
  expect(rpc('member','getCollaborationState').polls[1]).toMatchObject({resultsHidden:false,counts:[0,0]});
  expect(rpc('member','getCollaborationState').polls[0]).toMatchObject({counts:[1,1],votes:{member:1}});
 });
});

it('shares the active tab with current and later room members until a moderator stops sharing', () => {
 const {rpc,room,b}=setup();
 const other=setup();
 expect(()=>rpc('member','setSharedActivity',{tab:'notes'})).toThrow('Host');
 expect(()=>rpc('host','setSharedActivity',{tab:'arbitrary'})).toThrow();
 for(const encrypted of [false,true]){
  room.settings.e2eeRequired=encrypted;
  rpc('host','setSharedActivity',{tab:'board'});
  expect(JSON.parse(b.send.mock.lastCall![0])).toMatchObject({method:'sharedActivityChanged',params:{tab:'board'}});
  expect(rpc('member','getSharedActivity')).toEqual({tab:'board'});
  rpc('host','setSharedActivity',{tab:null});
  expect(rpc('member','getSharedActivity')).toEqual({tab:null});
 }
 expect(other.b.send).not.toHaveBeenCalled();
});

it('keeps the ordinary whiteboard readable when editing is restricted', () => {
 const {rpc,room}=setup();
 room.settings.allowScreenShare=false;
 expect(()=>rpc('member','collaborationAction',{type:'sticky:add',color:'yellow',text:'Idea'})).toThrow('permission');
 rpc('host','collaborationAction',{type:'sticky:add',color:'yellow',text:'Agenda'});
 expect(rpc('member','getCollaborationState').stickyNotes[0].text).toBe('Agenda');
});

it('restricts webinar whiteboard edits to hosts and stage presenters and batches large poll votes', () => {
 vi.useFakeTimers();
 try {
  const room = roomManager.getOrCreateRoom(`webinar-collab-${crypto.randomUUID()}`);
  room.settings.webinar = true;
  room.settings.allowScreenShare = true;
  const hostWs = { readyState: 1, send: vi.fn() };
  const peers = Array.from({ length: 6 }, (_, i) => ({
   id: `att-${i}`,
   ws: { readyState: 1, send: vi.fn() },
   role: 'member' as const,
   displayName: `Attendee ${i}`,
  }));
  room.peers.set('host', { id: 'host', ws: hostWs, role: 'host', displayName: 'Host' } as unknown as PeerState);
  for (const p of peers) room.peers.set(p.id, p as unknown as PeerState);
  const rpc = (id: string, ws: any, method: string, params: any = {}) => collaborationRpc(ws, room.id, id, method, params) as any;

  expect(() => rpc('att-0', peers[0].ws, 'collaborationAction', { type: 'sticky:add', color: 'yellow', text: 'Nope' })).toThrow('stage presenters');
  room.stage.add('att-0');
  expect(rpc('att-0', peers[0].ws, 'collaborationAction', { type: 'sticky:add', color: 'yellow', text: 'On stage note' }).stickyNotes).toHaveLength(1);
  room.stage.delete('att-0');
  expect(() => rpc('att-0', peers[0].ws, 'collaborationAction', { type: 'sticky:add', color: 'blue', text: 'Removed' })).toThrow('stage presenters');

  const created = rpc('host', hostWs, 'collaborationAction', { type: 'poll:create', question: 'Live topic?', options: ['A', 'B'], results: 'live' });
  const pollId = created.polls[0].id;
  hostWs.send.mockClear();
  const r1 = rpc('att-0', peers[0].ws, 'collaborationAction', { type: 'poll:vote', id: pollId, option: 0 });
  const r2 = rpc('att-1', peers[1].ws, 'collaborationAction', { type: 'poll:vote', id: pollId, option: 1 });
  expect(r1.polls[0].total).toBe(1);
  expect(r2.polls[0].total).toBe(2);
  // Large room batches intermediate poll vote broadcasts at 800ms intervals.
  expect(hostWs.send).not.toHaveBeenCalled();
  vi.advanceTimersByTime(800);
  expect(hostWs.send).toHaveBeenCalledTimes(1);
  const payload = JSON.parse(hostWs.send.mock.calls[0][0]);
  expect(payload.method).toBe('collaborationUpdated');
  expect(payload.params.polls[0].total).toBe(2);

  // Author or host can remove Q&A questions; host can remove polls.
  const asked = rpc('att-0', peers[0].ws, 'collaborationAction', { type: 'question:ask', text: 'Cleanup check?' });
  const qId = asked.questions[0].id;
  expect(() => rpc('att-1', peers[1].ws, 'collaborationAction', { type: 'question:remove', id: qId })).toThrow('Host');
  expect(rpc('att-0', peers[0].ws, 'collaborationAction', { type: 'question:remove', id: qId }).questions).toHaveLength(0);
  expect(() => rpc('att-0', peers[0].ws, 'collaborationAction', { type: 'poll:remove', id: pollId })).toThrow('Host');
  expect(rpc('host', hostWs, 'collaborationAction', { type: 'poll:remove', id: pollId }).polls).toHaveLength(0);
 } finally {
  vi.useRealTimers();
 }
});
