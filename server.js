import {createServer} from 'node:http'
import {createHmac, timingSafeEqual} from 'node:crypto'
import {readFileSync, mkdirSync} from 'node:fs'
import {dirname} from 'node:path'
import {DatabaseSync} from 'node:sqlite'

const demo = process.argv.includes('--demo')
const token = process.env.BOT_TOKEN
const ownerName = (process.env.ADMIN_USERNAME || 'k3n89').toLowerCase()
const ownerId = process.env.ADMIN_TELEGRAM_ID
const appUrl = process.env.APP_URL
if (!demo && (!token || !appUrl || new URL(appUrl).protocol !== 'https:')) {
  throw new Error('Укажите BOT_TOKEN и HTTPS-адрес APP_URL в .env')
}
const dbPath = demo ? ':memory:' : process.env.DB_PATH || './data/mak.sqlite'
mkdirSync(dirname(dbPath), {recursive:true})
const db = new DatabaseSync(dbPath)
db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, name TEXT, username TEXT, role TEXT DEFAULT 'buyer', started INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS menu(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, category TEXT, description TEXT, price INTEGER, prepaid INTEGER, sold_day TEXT);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, request_id TEXT, phone TEXT, pickup TEXT, lines TEXT, total INTEGER, prepaid INTEGER, pay_phone TEXT, pay_bank TEXT, status TEXT DEFAULT 'pending', rating INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id,request_id));
CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT, message TEXT, attempts INTEGER DEFAULT 0, next_at INTEGER DEFAULT 0);
`)
const get = (sql,...args) => db.prepare(sql).get(...args)
const all = (sql,...args) => db.prepare(sql).all(...args)
const run = (sql,...args) => db.prepare(sql).run(...args)
const setting = key => get('SELECT value FROM settings WHERE key=?',key)?.value
const set = (key,value) => run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',key,value)
function transaction(fn) {
  db.exec('BEGIN IMMEDIATE')
  try { const result = fn(); db.exec('COMMIT'); return result }
  catch (error) { db.exec('ROLLBACK'); throw error }
}
transaction(()=>{
  if (!all('PRAGMA table_info(menu)').some(column=>column.name==='photo_url')) {
    db.exec("ALTER TABLE menu ADD COLUMN photo_url TEXT NOT NULL DEFAULT ''")
  }
})
const statuses = {pending:'Ожидает подтверждения', cooking:'Готовится', ready:'Готов к выдаче', completed:'Завершён', cancelled:'Отменён'}
const next = {pending:'cooking', cooking:'ready', ready:'completed'}
const local = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Vladivostok',dateStyle:'short',timeStyle:'short'})
const clock = () => local.format(new Date()).split(' ')
const clean = (value,max) => typeof value === 'string' ? value.trim().slice(0,max) : ''
function requireThat(condition,message,code=400) {
  if (!condition) throw Object.assign(new Error(message),{code})
}
function identity(user, started=0, canClaimOwner=false) {
  const id = String(user.id)
  run(`INSERT INTO users(id,name,username,started) VALUES(?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name,username=excluded.username,started=max(users.started,excluded.started)`,
    id,clean(user.first_name,80),clean(user.username,40),started)
  if (canClaimOwner && !ownerId && !setting('owner') && user.username?.toLowerCase() === ownerName) set('owner',id)
  const record = get('SELECT * FROM users WHERE id=?',id)
  if (id === (ownerId || setting('owner'))) record.role = 'admin'
  return record
}
function authenticate(req) {
  if (demo) {
    const id = ({buyer:'1',seller:'2',admin:'3'})[req.headers['x-demo-role']] || '1'
    return get('SELECT * FROM users WHERE id=?',id)
  }
  const params = new URLSearchParams(req.headers['x-telegram-init'] || '')
  const hash = params.get('hash') || ''
  params.delete('hash')
  params.sort()
  const check = [...params].map(([key,value])=>key+'='+value).join('\n')
  const secret = createHmac('sha256','WebAppData').update(token).digest()
  const expected = createHmac('sha256',secret).update(check).digest()
  const age = Date.now()/1000 - Number(params.get('auth_date'))
  requireThat(/^[a-f0-9]{64}$/.test(hash) && timingSafeEqual(expected,Buffer.from(hash,'hex')) && age >= -60 && age < 86400,'Откройте приложение заново через бота',401)
  const user = JSON.parse(params.get('user') || 'null')
  requireThat(Number.isSafeInteger(user?.id) && user.id > 0,'Профиль Telegram недоступен',401)
  return identity(user,0,true)
}
function enqueue(chat,message) {
  if (!demo) run('INSERT INTO outbox(chat,message) VALUES(?,?)',chat,message)
}
function ordersFor(user,staff=false) {
  const rows = staff ? all('SELECT * FROM orders ORDER BY id DESC') : all('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC',user.id)
  return rows.map(({pay_phone,pay_bank,request_id,...order}) => ({...order,lines:JSON.parse(order.lines),payment:order.prepaid && order.status==='pending' ? {phone:pay_phone,bank:pay_bank} : null}))
}
function menu() {
  const [day] = clock()
  return all('SELECT * FROM menu ORDER BY id').map(({sold_day,...item})=>({...item,available:sold_day!==day}))
}
function api(path,method,user,body) {
  const staff = user.role !== 'buyer'
  const admin = user.role === 'admin'
  if (method === 'GET' && path === '/api/state') return {
    demo,user,menu:menu(),orders:ordersFor(user),staffOrders:staff ? ordersFor(user,true):[],
    users:admin ? all('SELECT id,name,username,role FROM users ORDER BY name').filter(row=>row.id!==(ownerId||setting('owner')|| (demo?'3':''))) : [],
    payment:admin ? {phone:setting('pay_phone'),bank:setting('pay_bank')} : undefined,
    paymentConfigured:Boolean(setting('pay_phone') && setting('pay_bank')),
    statuses, day:clock()[0]
  }
  requireThat(method==='POST','Маршрут не найден',404)
  if (['/api/rate','/api/status','/api/stock'].includes(path) || (path==='/api/menu' && (body.id || body.remove))) {
    requireThat(Number.isSafeInteger(body.id) && body.id>0,'Проверьте номер записи')
  }
  if (path === '/api/order') return transaction(()=>{
    const requestId = clean(body.requestId,70)
    requireThat(/^[\w-]{12,70}$/.test(requestId),'Обновите страницу и повторите заказ')
    const existing = get('SELECT id FROM orders WHERE user_id=? AND request_id=?',user.id,requestId)
    if (existing) return existing
    const phone = clean(body.phone,40)
    requireThat(/^\+?[\d ()-]+$/.test(phone) && [10,11].includes(phone.replace(/\D/g,'').length),'Укажите корректный номер телефона')
    requireThat(Array.isArray(body.items) && body.items.length>0 && body.items.length<=100,'Проверьте корзину')
    const [day,time] = clock()
    requireThat(typeof body.time==='string','Укажите время получения')
    const pickup = body.time.trim()
    requireThat(!pickup || (/^([01]\d|2[0-3]):[0-5]\d$/.test(pickup) && pickup>time),'Выберите время позже текущего по Владивостоку')
    const ids = new Set()
    const lines = body.items.map(line=>{
      requireThat(line && typeof line==='object','Проверьте корзину')
      const {id,qty} = line
      requireThat(Number.isInteger(id) && Number.isInteger(qty) && qty>=1 && qty<=99 && !ids.has(id),'Проверьте количество в корзине')
      ids.add(id)
      const item = get('SELECT * FROM menu WHERE id=?',id)
      requireThat(item && item.sold_day!==day,'Позиция больше не доступна. Обновите меню')
      return {id,name:item.name,price:item.price,prepaid:item.prepaid,qty}
    })
    const prepaid = Number(lines.some(item=>item.prepaid))
    const payPhone=prepaid ? setting('pay_phone') : null
    const payBank=prepaid ? setting('pay_bank') : null
    requireThat(!prepaid || (payPhone && payBank),'Реквизиты пока не настроены. Свяжитесь с кофейней')
    const total = lines.reduce((sum,item)=>sum+item.price*item.qty,0)
    const result = run('INSERT INTO orders(user_id,request_id,phone,pickup,lines,total,prepaid,pay_phone,pay_bank) VALUES(?,?,?,?,?,?,?,?,?)',
      user.id,requestId,phone,pickup ? day+' '+pickup:'Побыстрее',JSON.stringify(lines),total,prepaid,payPhone,payBank)
    const id = Number(result.lastInsertRowid)
    const admins = new Set(all("SELECT id FROM users WHERE role='admin'").map(row=>row.id))
    const primary = ownerId || setting('owner')
    if (primary) admins.add(primary)
    for (const chat of admins) enqueue(chat,'Новый заказ №'+id+'. Откройте приложение и перейдите в раздел «Заказы».')
    enqueue(user.id,'Заказ №'+id+' ожидает подтверждения.'+(prepaid ? '\nПредоплата за заказ: '+total+' ₽. Перевод на '+payPhone+', банк: '+payBank+'.':''))
    return {id}
  })
  if (path === '/api/rate') {
    requireThat(Number.isInteger(body.rating) && body.rating>=1 && body.rating<=5,'Выберите оценку от 1 до 5')
    const result = run("UPDATE orders SET rating=? WHERE id=? AND user_id=? AND status='completed' AND rating IS NULL",body.rating,body.id,user.id)
    requireThat(result.changes,'Оценка уже сохранена или заказ недоступен',409)
    return {}
  }
  requireThat(staff,'Недостаточно прав',403)
  if (path === '/api/status') return transaction(()=>{
    const order = get('SELECT * FROM orders WHERE id=?',body.id)
    requireThat(order && (next[order.status]===body.status || (body.status==='cancelled' && order.status==='pending')),'Статус заказа изменился. Обновите список',409)
    const paymentReceived = order.prepaid && body.status==='cooking'
    requireThat(!paymentReceived || body.paid===true,'Подтвердите получение оплаты')
    run('UPDATE orders SET status=? WHERE id=?',body.status,order.id)
    const statusMessage = paymentReceived ? 'Оплата получена, заказ готовим' : statuses[body.status]
    enqueue(order.user_id,'Заказ №'+order.id+'. '+statusMessage+(body.status==='completed' ? '. Оцените заказ в приложении.':'.'))
    return {}
  })
  if (path === '/api/stock') {
    requireThat(typeof body.available==='boolean','Укажите наличие')
    requireThat(run('UPDATE menu SET sold_day=? WHERE id=?',body.available?null:clock()[0],body.id).changes,'Позиция удалена',404)
    return {}
  }
  requireThat(admin,'Недостаточно прав',403)
  if (path === '/api/menu') {
    if (body.remove===true) return {removed:run('DELETE FROM menu WHERE id=?',body.id).changes}
    const name=clean(body.name,90), category=clean(body.category,45), description=clean(body.description,300)
    requireThat(name && category && Number.isInteger(body.price) && body.price>0 && body.price<=100000,'Заполните название, категорию и цену в рублях')
    const photo=body.photo_url
    const photoUrl=typeof photo==='string'?photo.trim():''
    const parsedPhoto=photoUrl && URL.parse(photoUrl)
    requireThat(photo===undefined || (typeof photo==='string' && (!photoUrl ||
      (photoUrl.length<=2048 && parsedPhoto?.protocol==='https:' && !parsedPhoto.username && !parsedPhoto.password))),
      'Укажите прямую HTTPS-ссылку на фото')
    const values=[name,category,description,body.price,Number(body.prepaid===true)]
    if (body.id) requireThat(run('UPDATE menu SET name=?,category=?,description=?,price=?,prepaid=?,photo_url=COALESCE(?,photo_url) WHERE id=?',...values,photo===undefined?null:photoUrl,body.id).changes,'Позиция удалена',404)
    else run('INSERT INTO menu(name,category,description,price,prepaid,photo_url) VALUES(?,?,?,?,?,?)',...values,photoUrl)
    return {}
  }
  if (path === '/api/payment') return transaction(()=>{
    const phone=clean(body.phone,40),bank=clean(body.bank,80)
    requireThat(/^\+?[\d ()-]+$/.test(phone) && [10,11].includes(phone.replace(/\D/g,'').length) && bank,'Укажите номер телефона и банк')
    set('pay_phone',phone); set('pay_bank',bank)
    return {}
  })
  if (path === '/api/role') {
    requireThat(typeof body.id==='string' && ['buyer','seller','admin'].includes(body.role) && ![ownerId,setting('owner'),demo?'3':''].includes(body.id),'Роль владельца закреплена')
    requireThat(run('UPDATE users SET role=? WHERE id=?',body.role,body.id).changes,'Пользователь не найден',404)
    return {}
  }
  requireThat(false,'Маршрут не найден',404)
}
if (!setting('seeded')) transaction(()=>{
  for (const item of [
    ['Кальцоне','Выпечка','Горячая выпечка с начинкой',260],
    ['Круассан','Выпечка','Слоёный круассан',350],
    ['Сосиска в тесте','Выпечка','Одна сосиска в тесте',150],
    ['Сосиска в тесте и чай','Комбо','Одна сосиска в тесте и стакан чая',130],
    ['Плов, 250 г','Домашние обеды','Порция 250 г',280],
    ['Котлетка с гарниром, 250 г','Домашние обеды','Порция 250 г',280]
  ]) run('INSERT INTO menu(name,category,description,price,prepaid) VALUES(?,?,?,?,0)',...item)
  set('seeded','1')
})
if (demo) {
  for (const [id,name,role] of [['1','Покупатель','buyer'],['2','Продавец','seller'],['3','Демид','admin']])
    run('INSERT INTO users(id,name,username,role) VALUES(?,?,?,?)', id,name,id==='3'?'k3n89':'',role)
  set('pay_phone','+7 900 000-00-00')
  set('pay_bank','Тестовый банк')
  run('UPDATE menu SET prepaid=1,photo_url=? WHERE id=1','/demo-calzone.webp')
}

const assets = new Map([
  ['/',['index.html','text/html']],
  ['/app.js',['app.js','text/javascript']],
  ['/style.css',['style.css','text/css']],
  ['/mak-logo.webp',['mak-logo.webp','image/webp']],
  ...(demo ? [['/demo-calzone.webp',['demo-calzone.webp','image/webp']]] : [])
].map(([url,[file,type]])=>[url,[readFileSync(new URL('./public/'+file,import.meta.url)),type]]))
createServer(async(req,res)=>{
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('Cache-Control','no-store')
  try {
    const path = new URL(req.url,'http://localhost').pathname
    const asset=assets.get(path)
    if (asset && req.method==='GET') {
      res.setHeader('Content-Type',asset[1].startsWith('text/') ? asset[1]+'; charset=utf-8' : asset[1])
      return res.end(asset[0])
    }
    requireThat(path.startsWith('/api/'),'Страница не найдена',404)
    res.setHeader('Content-Type','application/json; charset=utf-8')
    let raw=''
    if(req.method==='POST') for await(const chunk of req) {
      raw+=chunk
      requireThat(raw.length<=32000,'Слишком большой запрос',413)
    }
    let body={}
    try { if(raw) body=JSON.parse(raw) } catch { requireThat(false,'Некорректный запрос') }
    requireThat(body && typeof body==='object' && !Array.isArray(body),'Некорректный запрос')
    res.end(JSON.stringify(api(path,req.method,authenticate(req),body)))
  } catch(error) {
    res.statusCode=Number.isInteger(error.code)?error.code:500
    if(res.statusCode===500) console.error(error)
    res.setHeader('Content-Type','application/json; charset=utf-8')
    res.end(JSON.stringify({error:res.statusCode===500?'Ошибка сервера':error.message}))
  }
}).listen(Number(process.env.PORT||3000),demo?'127.0.0.1':'0.0.0.0',()=>console.log('МАК — порт '+(process.env.PORT||3000)))

async function telegram(method,body) {
  const response=await fetch('https://api.telegram.org/bot'+token+'/'+method,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(35_000)
  })
  const data=await response.json()
  if(!data.ok) throw Object.assign(new Error(data.description || 'Telegram API'),{code:data.error_code,retryAfter:data.parameters?.retry_after})
  return data.result
}
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const keyboard=()=>({inline_keyboard:[[{text:'Открыть МАК',web_app:{url:appUrl}}]]})
async function poll() {
  let offset=Number(setting('bot_offset')||0)
  for(;;) {
    try {
      const updates=await telegram('getUpdates',{offset,timeout:25,allowed_updates:['message']})
      for(const update of updates) {
        const msg=update.message
        if(msg?.chat.type==='private' && msg.from && /^\/(start|menu)(?:@\w+)?(?:\s|$)/.test(msg.text||'')) {
          identity(msg.from,1,false)
          try { await telegram('sendMessage',{chat_id:msg.chat.id,text:'Кофейня «МАК». Откройте меню, чтобы сделать заказ или проверить его статус.',reply_markup:keyboard()}) }
          catch(error) { if(![400,403].includes(error.code)) throw error }
        }
        offset=update.update_id+1
        set('bot_offset',String(offset))
      }
    } catch(error) { console.error('Получение обновлений Telegram:',error.code||error.name); await pause(3000) }
  }
}
async function notify() {
  for(;;) {
    const job=get(`SELECT * FROM outbox AS job WHERE next_at<=? AND NOT EXISTS
      (SELECT 1 FROM outbox WHERE chat=job.chat AND id<job.id) ORDER BY id LIMIT 1`,Date.now())
    if(!job) { await pause(600); continue }
    try {
      await telegram('sendMessage',{chat_id:job.chat,text:job.message,reply_markup:keyboard()})
      run('DELETE FROM outbox WHERE id=?',job.id)
    } catch(error) {
      console.error('Уведомление Telegram:',error.code||error.name)
      if([400,403].includes(error.code)) run('DELETE FROM outbox WHERE id=?',job.id)
      else run('UPDATE outbox SET attempts=attempts+1,next_at=? WHERE id=?',Date.now()+1000*Math.max(error.retryAfter||0,Math.min(300,2**Math.min(job.attempts+1,9))),job.id)
    }
  }
}
if(!demo) { void poll(); void notify() }
