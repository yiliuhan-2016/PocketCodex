import http from 'node:http'
import {spawn,execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import readline from 'node:readline'
import {Writable} from 'node:stream'
import {fileURLToPath} from 'node:url'
process.chdir(path.dirname(fileURLToPath(import.meta.url)))
const ips=Object.values(os.networkInterfaces()).flat().map(i=>i.address).filter(x=>/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(x))
const ip=process.argv[2]||ips[0]||'127.0.0.1'
if(![...ips,'127.0.0.1'].includes(ip))throw Error('请指定本机局域网地址')
const cwd=fs.realpathSync(process.argv[3]||'./Project')
const mode=process.argv[4]==='full'?'danger-full-access':process.argv[4]==='write'?'workspace-write':'read-only'
let token=randomBytes(10).toString('hex')
const home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex')
let models=[],defaultModel='',defaultEffort=''
try{
 const config=fs.readFileSync(path.join(home,'config.toml'),'utf8').split(/^\[/m)[0]
 defaultModel=config.match(/^model\s*=\s*["']([^"']+)/m)?.[1]||''
 defaultEffort='low'
 const catalog=config.match(/^model_catalog_json\s*=\s*["']([^"']+)/m)?.[1]||path.join(home,'models_cache.json')
 models=JSON.parse(fs.readFileSync(catalog,'utf8')).models.filter(m=>m.visibility==='list').map(m=>({id:m.slug,name:m.display_name||m.slug,levels:m.supported_reasoning_levels.map(x=>x.effort),effort:m.default_reasoning_level}))
}catch{console.warn('未读取到模型列表，将使用 Codex 默认设置')}
const attempts=new Map()
function changeCode(code){
 if(typeof code!=='string'||!code)return false
 token=code;attempts.clear();console.log('配对码已更新，旧码失效。重启后重新生成。');return true
}
console.log('HTTP 明文传输配对码、对话及附件。仅限可信私人网络，切勿开放公网。')
let custom=false
if(process.stdin.isTTY){
 const silent=new Writable({write(chunk,enc,done){done()}})
 const input=readline.createInterface({input:process.stdin,output:silent,terminal:true,historySize:0})
 input.on('SIGINT',()=>process.exit(0))
 function ask(label){
  process.stdout.write(label)
  return new Promise(resolve=>input.question('',answer=>{console.log();resolve(answer)}))
 }
 console.log('随行 Codex  |  第一步 · 设置配对码\n输入时不显示字符。配对码可自由设置，空格也算字符。')
 while(true){
  const code=await ask('请输入配对码（直接按回车自动生成） > ')
  if(!code)break

  if(code!==await ask('请再输入一次确认 > ')){console.log('两次输入不一致，请重新设置。');continue}
  token=code;custom=true;break
 }
 input.close()
 console.log('第二步 · 正在启动服务…')
}
let child=null,status='就绪',thread='',log=[],stopping=false
const types={jpg:'image/jpeg',png:'image/png',webp:'image/webp',mp4:'video/mp4',mov:'video/quicktime',webm:'video/webm'}
const limit=100*1024*1024,files=new Map(),inbox=fs.mkdtempSync(path.join(os.tmpdir(),'PocketMedia-'))
const uid=()=>randomBytes(16).toString('hex')
const historyDir=path.join(process.env.LOCALAPPDATA,'PocketCodex','history')
fs.mkdirSync(historyDir,{recursive:true})
const historyPath=path.join(historyDir,Buffer.from(cwd.toLowerCase()).toString('base64url')+'.json')
let history=fs.existsSync(historyPath)?JSON.parse(fs.readFileSync(historyPath,'utf8')):[]
let current=history[0]?.id||uid(),activeEffort='low'
if(history.length){thread=history[0].thread;log=history[0].log}
function saveChat(){
 if(!log.length)return
 const entry={id:current,thread,log,title:history.find(h=>h.id===current)?.title||log.find(m=>m.role==='我')?.text.slice(0,45)||'对话',time:Date.now()}
 history=[entry,...history.filter(h=>h.id!==current)]
 try{
 fs.writeFileSync(historyPath+'.tmp',JSON.stringify(history,(k,v)=>k==='media'?[]:v))
 fs.renameSync(historyPath+'.tmp',historyPath)
 }catch{console.error('保存对话失败，请检查本机磁盘空间');status='历史保存失败'}
}

function detect(b){
 if(b[0]===255&&b[1]===216&&b[2]===255)return 'jpg'
 if(b.subarray(0,8).toString('hex')==='89504e470d0a1a0a')return 'png'
 if(b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')return 'webp'
 if(b.toString('ascii',4,8)==='ftyp')return b.toString('ascii',8,12)==='qt  '?'mov':'mp4'
 if(b.subarray(0,4).toString('hex')==='1a45dfa3')return 'webm'
}
function storeMedia(buf,source='phone'){
 if([...files.values()].reduce((n,f)=>n+f.meta.size,0)+buf.length>1024**3)throw Error('附件已满，请重启服务'); const ext=detect(buf)
 if(!ext||buf.length>limit)throw Error('格式不支持或文件超过 100 MB')
 const id=uid(),file=path.join(inbox,id+'.'+ext)
 fs.writeFileSync(file,buf,{flag:'wx'})
 const meta={id,type:types[ext],size:buf.length,name:source+'-'+id.slice(0,6)+'.'+ext}
 files.set(id,{file,meta})
 return meta
}
function replyMedia(text){
 const media=[]
 const clean=text.replace(/\[\[media:([^\]\r\n]+)\]\]/gi,(_,ref)=>{
 try{
 if(media.length>=4)throw Error()
 const old=files.get(ref.trim())
 if(old){media.push(old.meta);return ''}
 if(/[:*?"<>|]/.test(ref)||path.isAbsolute(ref)||!/[.](png|jpe?g|webp|mp4|mov|webm)$/i.test(ref))throw Error()
 const p=fs.realpathSync(path.resolve(cwd,ref.trim()))
 const rel=path.relative(cwd,p),st=fs.statSync(p)
 if(rel.startsWith('..')||path.isAbsolute(rel)||!st.isFile()||st.size>limit)throw Error()
 media.push(storeMedia(fs.readFileSync(p),'codex'));return ''
 }catch{return '（附件不可用，请检查项目路径、格式或文件大小）'}
 })
 add('Codex',clean.trim(),media)
}
let uploading=false
async function upload(req,reply){
 if(uploading)return reply(409,'另一个附件正在传输')
 const n=Number(req.headers['content-length'])
 if(!Number.isInteger(n)||n<12||n>limit)return reply(413,'请选择不超过 100 MB 的媒体文件')
 if(fs.statfsSync(inbox).bavail*fs.statfsSync(inbox).bsize<n+200*1024*1024)return reply(507,'电脑磁盘空间不足')
 uploading=true
 try{
 const chunks=[]
 for await(const c of req)chunks.push(c)
 if(req.headers.authorization!=='Bearer '+encodeURIComponent(token))return reply(401,'请重新配对')
 reply(200,storeMedia(Buffer.concat(chunks)))
 }catch(e){reply(400,e.message.includes('附件已满')?e.message:'请使用 JPG、PNG、WebP、MP4、MOV 或 WebM')}
 finally{uploading=false}
}
function add(role,text,media=[]){log.push({role,text:String(text).slice(-24000),media});saveChat()}
function run(prompt,model,effort,attachments){
 const media=[],images=[],notes=[]
 for(const a of attachments){
 const f=files.get(a.id)
 media.push(f.meta)
 const video=f.meta.type.startsWith('video/')
 images.push(video?files.get(a.preview).file:f.file)
 notes.push((video?'视频（附按时间顺序排列的六帧，未分析音频）':'图片')+' ID '+a.id+' 原件 '+f.file)
 }
 const context='\n\n[网页附件协议] 仅在用户要求发送或展示媒体时，使用 [[media:项目内实际存在的相对路径]] 发送图片或视频，例如 [[media:demo.png]]。也可使用 [[media:附件ID]] 回传原件。每次最多4件，每件100MB。支持 JPG PNG WebP MP4 MOV WebM。不要伪造文件。\n'+notes.join('\n')
 effort=effort||'low';activeEffort=effort
 const p=child=spawn(process.env.POCKET_CLI||'codex.exe',['exec','--sandbox',mode,'--skip-git-repo-check','--json',...(model?['--model',model]:[]),...(effort?['--effort',effort]:[]),...(thread?['resume',thread]:[]),...images.flatMap(file=>['--image',file]),'-'],{cwd,windowsHide:true})
 stopping=false;status='执行中';add('我',prompt,media)
 let error='',failed=false
 p.stdin.on('error',()=>{});p.stdin.end(prompt+context)
 p.stderr.on('data',b=>error=(error+b).slice(-1600))
 p.on('error',e=>error=e.message)
 readline.createInterface({input:p.stdout}).on('line',line=>{
 let e;try{e=JSON.parse(line)}catch{return}
 if(e.type==='thread.started'&&/^[0-9a-f-]{36}$/i.test(e.thread_id))thread=e.thread_id
 if(e.type==='item.started')status=e.item.type==='command_execution'?'运行命令':'处理中'
 if(e.type==='item.completed'){
 const i=e.item
 if(i.type==='agent_message')replyMedia(i.text)
 if(i.type==='command_execution')add('命令',i.command+' · '+i.exit_code)
 if(i.type==='file_change')add('文件',i.changes.map(c=>c.path).join('\n'))
 }
 if(e.type==='turn.failed'){failed=true;add('错误',e.error?.message||'任务失败')}
 if(e.type==='error')status=String(e.message).slice(0,100)
 })
 p.on('close',code=>{
 status=stopping?'已停止':code||failed?'失败':'已完成'
 if(code&&!failed&&!stopping){console.error(error);add('错误','请查看电脑窗口中的 Codex 日志')}
 child=null;saveChat()
 })
}
const server=http.createServer(async(req,res)=>{
 if(req.headers.host!==ip+':8743'&&req.headers.host!=='127.0.0.1:8744'){res.writeHead(403);return res.end()}
 if(req.headers.origin&&req.headers.origin!=='http://'+req.headers.host){res.writeHead(403);return res.end()}
 res.setHeader('Cache-Control','no-store')
 res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'")
 function reply(n,data){res.writeHead(n,{'Content-Type':'application/json'});res.end(JSON.stringify(data))}
 if(req.url==='/'&&req.method==='GET'){res.setHeader('Content-Type','text/html;charset=utf-8');return res.end(fs.readFileSync('index.html'))}
 if(req.method!=='POST'||!['/api','/upload'].includes(req.url)&&!req.url.startsWith('/media/'))return reply(404,'无此接口')
 const peer=req.socket.remoteAddress
 let a=attempts.get(peer)
 if(a&&Date.now()-a.start>60000)a=null
 if(a?.count>=8)return reply(429,'尝试次数过多，请一分钟后再试')
 if(req.headers.authorization!=='Bearer '+encodeURIComponent(token)){
 attempts.set(peer,{start:a?.start||Date.now(),count:(a?.count||0)+1})
 return reply(401,'配对码无效，请使用电脑端最新配对码')
 }
 attempts.delete(peer)
 if(req.url==='/upload')return upload(req,reply)
 if(req.url.startsWith('/media/')){
 const f=files.get(req.url.slice(7))
 if(!f)return reply(404,'附件不存在')
 res.writeHead(200,{'Content-Type':f.meta.type,'Content-Length':f.meta.size,'X-Content-Type-Options':'nosniff'})
 const stream=fs.createReadStream(f.file);stream.on('error',()=>res.destroy());stream.pipe(res);return
 }
 try{
 let body='';req.setEncoding('utf8')
 for await(const chunk of req){body+=chunk;if(body.length>16000)return reply(413,'内容过长')}
 const {action,chatId,prompt,model='',effort='',code,attachments=[]}=JSON.parse(body)
 if(req.headers.authorization!=='Bearer '+encodeURIComponent(token))return reply(401,'请重新配对')
 if(action==='pair'){
 if(peer!=='127.0.0.1'||req.headers.origin!=='http://127.0.0.1:8744')return reply(403,'仅限电脑本机修改')
 if(!changeCode(code))return reply(400,'配对码不能为空')
 }
 if(action==='send'){
 if(!Array.isArray(attachments)||attachments.length>4||attachments.some(a=>!files.has(a?.id)||(files.get(a.id).meta.type.startsWith('video/')&&files.get(a.preview)?.meta.type!=='image/jpeg')))return reply(400,'请重新选择附件')
 const selected=models.find(m=>m.id===model)
 if(typeof model!=='string'||typeof effort!=='string'||(model&&!selected)||(effort&&!selected?.levels.includes(effort)))return reply(400,'模型或思考强度不可用，请刷新')
 }
 if(action==='send'||action==='new'){
 if(child)return reply(409,'有任务正在执行')
 if(action==='new'){current=uid();thread='';log=[];status='就绪'}
 else if(typeof prompt==='string'&&prompt.trim())run(prompt.trim(),model,effort,attachments)
 else return reply(400,'请输入任务')
 }
 if(action==='open'){
 if(child)return reply(409,'请等当前任务完成后再切换')
 const h=history.find(x=>x.id===chatId)
 if(!h)return reply(404,'未找到对话')
 current=h.id;thread=h.thread;log=h.log;status='就绪'
 }
 if(action==='stop'&&child&&child.pid){
 stopping=true
 try{execFileSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true})}catch{stopping=false;return reply(500,'未能停止')}
 }
 reply(200,{current,activeEffort,chats:history.map(({id,title,time})=>({id,title,time})),models,defaultModel,defaultEffort,project:path.basename(cwd),mode,status,busy:!!child,log})
 }catch{reply(400,'请求错误')}
})
const local=http.createServer((req,res)=>{
 if(req.headers.host!=='127.0.0.1:8744'){res.writeHead(403);return res.end()}
 server.emit('request',req,res)
})
local.on('error',e=>console.error('电脑入口启动失败',e.message))
local.listen(8744,'127.0.0.1',()=>console.log('电脑地址 http://127.0.0.1:8744'))
server.on('error',e=>console.error('手机入口启动失败',e.message))
server.listen(8743,ip,()=>console.log('手机地址 http://'+ip+':8743\n'+(custom?'自设配对码已生效':'配对码 '+token)+'\n'+cwd+' '+mode+'\nCtrl+C 关闭'))
process.on('exit',()=>{for(const f of files.values())try{fs.unlinkSync(f.file)}catch{};try{fs.rmdirSync(inbox)}catch{}})
process.on('SIGINT',()=>{if(child?.pid)try{execFileSync('taskkill',['/PID',String(child.pid),'/T','/F'])}catch{}process.exit()})


