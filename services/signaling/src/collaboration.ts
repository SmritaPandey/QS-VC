import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { roomManager, type RoomState, type PeerState } from './room-manager.js';

interface Stroke { id:string; authorId:string; points:{x:number;y:number}[]; color:string; width:number }
/** live: everyone sees results as votes come in; afterClose: results shown when the host closes the poll; hosts: only hosts/co-hosts ever see results. */
type PollResults = 'live'|'afterClose'|'hosts';
interface Poll { id:string; question:string; options:string[]; votes:Record<string,number>; closed:boolean; results:PollResults; anonymous:boolean }
interface Question { id:string; text:string; authorId:string; authorName:string; voters:string[]; answer:string }
interface FileEntry { id:string; name:string; mime:string; size:number; authorId:string; authorName:string; data:string }
const stickyColors = ['yellow', 'orange', 'blue', 'purple', 'pink'] as const;
interface StickyNote { id:string; authorId:string; authorName:string; text:string; color:typeof stickyColors[number]; version:number }
const b64 = (min:number, max:number) => z.string().min(min).max(max)
 .regex(/^[A-Za-z0-9+/]+={0,2}$/).refine(value => value.length % 4 === 0);
const encryptedNotesSchema = z.object({
 version:z.literal(1), room:z.string(), epoch:b64(44,44), senderPeerId:z.string(),
 revision:z.number().int().min(1), noteVersion:z.number().int().min(1),
 nonce:b64(16,16), ciphertext:b64(24,43712), signature:b64(6000,8192),
}).strict();
const encryptedFileSchema = encryptedNotesSchema.extend({fileId:z.string().uuid(),noteVersion:z.literal(1)});
interface SecureNotesRecord { encrypted:z.infer<typeof encryptedNotesSchema>; signingPublicKey:string }
interface SecureFileRecord { encrypted:z.infer<typeof encryptedFileSchema>; signingPublicKey:string; authorId:string; authorName:string; authorSigningKey:string }
const activityTab = z.enum(['board', 'polls', 'questions', 'notes', 'files']);
interface State { sharedTab?: z.infer<typeof activityTab>; secureFiles:Map<string,SecureFileRecord>; secureNotes?:SecureNotesRecord; revision:number; strokes:Stroke[]; stickyNotes:StickyNote[]; notes:{text:string;version:number}; polls:Poll[]; questions:Question[]; files:FileEntry[]; rates:Map<string,{at:number;count:number}>; voteBroadcastTimer?: ReturnType<typeof setTimeout> }
const states = new WeakMap<RoomState,State>();
const idSchema=z.string().uuid();
const text=(max:number)=>z.string().trim().min(1).max(max);
const schemas = z.discriminatedUnion('type',[
 z.object({type:z.literal('stroke:add'),points:z.array(z.object({x:z.number().min(0).max(1),y:z.number().min(0).max(1)})).min(2).max(1000),color:z.string().regex(/^#[0-9a-fA-F]{6}$/),width:z.number().min(1).max(12)}),
 z.object({type:z.literal('stroke:undo'),id:idSchema}),z.object({type:z.literal('board:clear')}),
 z.object({type:z.literal('sticky:add'),text:text(240),color:z.enum(stickyColors)}),
 z.object({type:z.literal('sticky:update'),id:idSchema,text:text(240),color:z.enum(stickyColors),version:z.number().int().nonnegative()}),
 z.object({type:z.literal('sticky:remove'),id:idSchema,version:z.number().int().nonnegative()}),
 z.object({type:z.literal('notes:update'),text:z.string().max(20000),version:z.number().int().nonnegative()}),
 z.object({type:z.literal('poll:create'),question:text(300),options:z.array(text(120)).min(2).max(6),results:z.enum(['live','afterClose','hosts']).default('live')}),
 z.object({type:z.literal('poll:vote'),id:idSchema,option:z.number().int().nonnegative()}),z.object({type:z.literal('poll:close'),id:idSchema}),z.object({type:z.literal('poll:publish'),id:idSchema}),z.object({type:z.literal('poll:remove'),id:idSchema}),
 z.object({type:z.literal('question:ask'),text:text(1000)}),z.object({type:z.literal('question:vote'),id:idSchema}),z.object({type:z.literal('question:answer'),id:idSchema,answer:text(2000)}),z.object({type:z.literal('question:remove'),id:idSchema}),
 z.object({type:z.literal('file:add'),name:text(120).regex(/^[^/\\\x00-\x1f]+$/),mime:z.enum(['image/png','image/jpeg','text/plain','application/pdf']),data:z.string().max(43692).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)}),
 z.object({type:z.literal('file:remove'),id:idSchema}),
]);
function fail(message:string):never { throw new Error(message); }
function context(ws:any,roomId:string,peerId:string) {
 const room=roomManager.getRoom(roomId); const peer=room?.peers.get(peerId);
 if(!room||!peer||peer.ws!==ws) fail('Not joined a room');
 let state=states.get(room);
 if(!state){state={secureFiles:new Map(),revision:0,strokes:[],stickyNotes:[],notes:{text:'',version:0},polls:[],questions:[],files:[],rates:new Map()};states.set(room,state);}
 return {room,peer,state};
}
const isManager=(peer?:PeerState)=>peer?.role==='host'||peer?.role==='co-host';
/** What one viewer may see of a poll: hidden results carry only the viewer's own vote and the total. */
function pollFor(poll:Poll,viewer?:PeerState){
 const visible=isManager(viewer)||poll.results==='live'||(poll.results==='afterClose'&&poll.closed);
 const total=Object.keys(poll.votes).length;
 if(isManager(viewer))return {...poll,total,resultsHidden:false};
 const own=viewer&&viewer.id in poll.votes?{[viewer.id]:poll.votes[viewer.id]}:{};
 if (!visible) return {...poll,votes:own,total,resultsHidden:true};
 const counts = poll.options.map(() => 0);
 for (const choice of Object.values(poll.votes)) counts[choice]++;
 return {...poll,votes:own,counts,total,resultsHidden:false};
}
function snapshot(state:State,viewer?:PeerState){return {revision:state.revision,strokes:state.strokes,stickyNotes:state.stickyNotes,notes:state.notes,polls:state.polls.map(poll=>pollFor(poll,viewer)),questions:state.questions,files:state.files.map(({data,...file})=>file)};}
function checkVoteCapacity(state:State){if(state.polls.reduce((n,p)=>n+Object.keys(p.votes).length,0)+state.questions.reduce((n,q)=>n+q.voters.length,0)>=1000)fail('Room vote limit reached');}
function host(peer:PeerState){if(peer.role!=='host'&&peer.role!=='co-host') fail('Host permission required');}
function own(peer:PeerState,authorId:string){if(peer.id!==authorId)host(peer);}
function broadcastCollaborationSnapshot(room:RoomState,state:State,excludePeerId?:string){
 if(state.voteBroadcastTimer){clearTimeout(state.voteBroadcastTimer);state.voteBroadcastTimer=undefined;}
 for(const viewer of room.peers.values()){
  if(viewer.id===excludePeerId||viewer.ws?.readyState!==1)continue;
  roomManager.sendToSocket(viewer.ws,'collaborationUpdated',snapshot(state,viewer),viewer.id);
 }
}
export function collaborationRpc(ws:any,roomId:string,peerId:string,method:string,params:unknown){
 const {room,peer,state}=context(ws,roomId,peerId);
 // Discard departed-peer throttle entries; state lives only as long as its room.
 for(const key of state.rates.keys())if(!room.peers.has(key))state.rates.delete(key);
 const now=Date.now();let rate=state.rates.get(peerId);
 if(!rate||now-rate.at>=1000){rate={at:now,count:0};state.rates.set(peerId,rate);}
 if(++rate.count>20)fail('Please slow down');
 if (method === 'getSharedActivity') return {tab:state.sharedTab ?? null};
 if (method === 'setSharedActivity') {
  host(peer);
  const {tab} = z.object({tab:activityTab.nullable()}).strict().parse(params);
  state.sharedTab = tab ?? undefined;
  roomManager.broadcast(room.id, 'sharedActivityChanged', {tab});
  return {tab};
 }
 if(method==='getEncryptedNotes'||method==='putEncryptedNotes'){
  if(!room.settings.e2eeRequired||!peer.e2eeKeyBundle)fail('Encrypted notes require a registered secure room member');
  if(method==='getEncryptedNotes')return state.secureNotes ?? null;
  const encrypted=encryptedNotesSchema.parse(params);
  if(encrypted.room!==room.id||encrypted.senderPeerId!==peerId)fail('Invalid secure notes sender or room');
  const current=state.secureNotes?.encrypted;
  if(encrypted.revision!==(current?.revision ?? 0)+1)fail('Shared notes changed. Load the latest copy before saving.');
  const noteVersion=current?.noteVersion ?? 0;
  const rewrap=current && encrypted.noteVersion===noteVersion &&
   room.e2eeKeyHolderPeerId===peerId && current.epoch!==encrypted.epoch;
  if(!rewrap && encrypted.noteVersion!==noteVersion+1)fail('Invalid secure notes version');
  state.secureNotes={encrypted,signingPublicKey:peer.e2eeKeyBundle.signingPublicKey};
  roomManager.broadcast(room.id,'encryptedNotesUpdated',state.secureNotes);
  return state.secureNotes;
 }
 if(method==='getEncryptedFiles'||method==='putEncryptedFile'||method==='removeEncryptedFile'){
  if(!room.settings.e2eeRequired||!peer.e2eeKeyBundle)fail('Encrypted files require a registered secure room member');
  if(method==='getEncryptedFiles')return [...state.secureFiles.values()];
  if(method==='removeEncryptedFile'){
   const {id}=z.object({id:idSchema}).strict().parse(params);
   const file=state.secureFiles.get(id);
   if(!file)fail('File not found');
   own(peer,file.authorId);
   state.secureFiles.delete(id);
  }else{
   const encrypted=encryptedFileSchema.parse(params);
   if(encrypted.room!==room.id||encrypted.senderPeerId!==peerId)fail('Invalid secure file sender or room');
   const current=state.secureFiles.get(encrypted.fileId);
   if(!current&&peer.role!=='host'&&!room.settings.allowFileShare)fail('Only the host can share files until permission is granted');
   if(current){
    if(room.e2eeKeyHolderPeerId!==peerId||encrypted.revision!==current.encrypted.revision+1||
     encrypted.epoch===current.encrypted.epoch)fail('Invalid secure file revision');
   }else if(encrypted.revision!==1||state.secureFiles.size>=10)fail('Secure file limit reached or invalid revision');
   state.secureFiles.set(encrypted.fileId,{
    encrypted, signingPublicKey:peer.e2eeKeyBundle.signingPublicKey,
    authorId:current?.authorId ?? peerId, authorName:current?.authorName ?? peer.displayName,
    authorSigningKey:current?.authorSigningKey ?? peer.e2eeKeyBundle.signingPublicKey,
   });
  }
  roomManager.broadcast(room.id,'encryptedFilesChanged',{},peerId);
  return true;
 }
 if(method==='getCollaborationState')return snapshot(state,peer);
 if(method==='getCollaborationFile'){
  const {id}=z.object({id:idSchema}).parse(params); const file=state.files.find(f=>f.id===id);if(!file)fail('File not found');return {...file};
 }
 const action=schemas.parse(params);
 if (/^(stroke:|sticky:|board:)/.test(action.type)) {
  const onStage = !room.settings.webinar || isManager(peer) || room.stage.has(peerId);
  if (!onStage) fail('Only webinar hosts and stage presenters can edit the whiteboard.');
  if (peer.role !== 'host' && !room.settings.allowScreenShare) {
   fail('The host must grant screen sharing permission before you can edit the whiteboard.');
  }
 }
 switch(action.type){
 case 'stroke:add':
  if(state.strokes.length>=500||state.strokes.reduce((n,s)=>n+s.points.length,0)+action.points.length>20000)fail('Whiteboard is full');
  state.strokes.push({id:randomUUID(),authorId:peerId,points:action.points,color:action.color,width:action.width});break;
 case 'stroke:undo':{const stroke=state.strokes.find(s=>s.id===action.id);if(!stroke)fail('Stroke not found');own(peer,stroke.authorId);state.strokes=state.strokes.filter(s=>s.id!==action.id);break;}
 case 'board:clear':host(peer);state.strokes=[];break;
 case 'sticky:add':
  if(state.stickyNotes.length>=60)fail('Sticky note limit reached');
  state.stickyNotes.push({id:randomUUID(),authorId:peerId,authorName:peer.displayName,text:action.text,color:action.color,version:0});
  break;
 case 'sticky:update':
 case 'sticky:remove':{
  const index=state.stickyNotes.findIndex(note=>note.id===action.id);
  const note=state.stickyNotes[index];
  if(!note)fail('Sticky note not found');
  own(peer,note.authorId);
  if(note.version!==action.version)fail('Sticky note changed. Refresh before saving.');
  if(action.type==='sticky:remove')state.stickyNotes.splice(index,1);
  else state.stickyNotes[index]={...note,text:action.text,color:action.color,version:note.version+1};
  break;
 }
 case 'notes:update':if(action.version!==state.notes.version)fail('Notes changed. Refresh before saving.');state.notes={text:action.text,version:state.notes.version+1};break;
 case 'poll:create':host(peer);if(state.polls.length>=20)fail('Poll limit reached');if(new Set(action.options).size!==action.options.length)fail('Use distinct poll options');state.polls.push({id:randomUUID(),question:action.question,options:action.options,votes:{},closed:false,results:action.results,anonymous:true});break;
 case 'poll:vote':{const poll=state.polls.find(p=>p.id===action.id);if(!poll||poll.closed||action.option>=poll.options.length)fail('Poll is unavailable');if(!(peerId in poll.votes))checkVoteCapacity(state);poll.votes[peerId]=action.option;break;}
 case 'poll:publish':{host(peer);const poll=state.polls.find(p=>p.id===action.id);if(!poll?.closed)fail('Close the poll before sharing results');poll.results='afterClose';break;}
 case 'poll:close':{host(peer);const poll=state.polls.find(p=>p.id===action.id);if(!poll)fail('Poll not found');poll.closed=true;break;}
 case 'poll:remove':{host(peer);const before=state.polls.length;state.polls=state.polls.filter(p=>p.id!==action.id);if(state.polls.length===before)fail('Poll not found');break;}
 case 'question:ask':if(state.questions.length>=100)fail('Question limit reached');state.questions.push({id:randomUUID(),text:action.text,authorId:peerId,authorName:peer.displayName,voters:[],answer:''});break;
 case 'question:vote':{const q=state.questions.find(q=>q.id===action.id);if(!q)fail('Question not found');if(!q.voters.includes(peerId)){checkVoteCapacity(state);q.voters.push(peerId);}break;}
 case 'question:answer':{host(peer);const q=state.questions.find(q=>q.id===action.id);if(!q)fail('Question not found');q.answer=action.answer;break;}
 case 'question:remove':{const q=state.questions.find(q=>q.id===action.id);if(!q)fail('Question not found');own(peer,q.authorId);state.questions=state.questions.filter(item=>item.id!==action.id);break;}
 case 'file:add':{
  if(peer.role!=='host'&&!room.settings.allowFileShare)fail('Only the host can share files until permission is granted');
  const extension = { 'image/png': /\.png$/i, 'image/jpeg': /\.jpe?g$/i, 'text/plain': /\.txt$/i, 'application/pdf': /\.pdf$/i }[action.mime];
  if(!extension.test(action.name))fail('Use a file extension matching its format');
  const data=Buffer.from(action.data,'base64');if(!data.length||data.length>32768||data.toString('base64')!==action.data)fail('Files must be 32 KB or smaller');
  const valid=action.mime==='image/png'?data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):action.mime==='image/jpeg'?data[0]===255&&data[1]===216&&data[2]===255:action.mime==='application/pdf'?data.subarray(0,5).toString()==='%PDF-':!data.includes(0)&&Buffer.from(data.toString('utf8')).equals(data)&&!/<\s*(?:!doctype|html|script|svg|iframe)/i.test(data.toString('utf8'));
  if(!valid)fail('File content does not match an allowed format');
  if(state.files.length>=20||state.files.reduce((n,f)=>n+f.size,0)+data.length>524288)fail('Room file limit reached');
  state.files.push({id:randomUUID(),name:action.name,mime:action.mime,size:data.length,data:action.data,authorId:peerId,authorName:peer.displayName});break;
 }
 case 'file:remove':{const file=state.files.find(f=>f.id===action.id);if(!file)fail('File not found');own(peer,file.authorId);state.files=state.files.filter(f=>f.id!==action.id);break;}
 }
 state.revision++;
 // In larger sessions, batch rapid poll vote tallies at ~800ms intervals so votes do not flood every screen.
 if(action.type==='poll:vote' && room.peers.size>=6){
  if(!state.voteBroadcastTimer){
   state.voteBroadcastTimer=setTimeout(()=>{
    state.voteBroadcastTimer=undefined;
    broadcastCollaborationSnapshot(room,state);
   },800);
   state.voteBroadcastTimer.unref?.();
  }
 }else{
  // Each person gets their own view, so hidden poll results never reach participants.
  broadcastCollaborationSnapshot(room,state,peerId);
 }
 return snapshot(state,peer);
}
