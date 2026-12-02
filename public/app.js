const tg = window.Telegram?.WebApp
tg?.ready()
tg?.expand()
const details = document.querySelector('#product-details')
const detailContent = document.querySelector('#product-detail-content')
let detailId = null
const screen = document.querySelector('#screen')
const nav = document.querySelector('#nav')
const profile = document.querySelector('#profile')
const demoBox = document.querySelector('#demo')
const notice = document.querySelector('#notice')
const escape = value => String(value ?? '').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char])
const rub = value => new Intl.NumberFormat('ru-RU').format(value)+' ₽'
const roles = {buyer:'Покупатель',seller:'Продавец',admin:'Администратор'}
const active = order => !['completed','cancelled'].includes(order.status)
let state
let page = 'menu'
let category = ''
let demoRole = 'buyer'
let cart = new Map()
let requestId = ''
let checkout = {phone:'',mode:'asap',time:''}
let editing = null
let orderFocus = null
let busy = false
let refreshVersion = 0

async function api(path,body) {
  const headers = {'x-telegram-init':tg?.initData || '', 'x-demo-role':demoRole}
  const options = {headers}
  if(body) {
    options.method='POST'
    headers['Content-Type']='application/json'
    options.body=JSON.stringify(body)
  }
  const response = await fetch('/api/'+path,options)
  const data = await response.json()
  if(!response.ok) throw new Error(data.error)
  return data
}
function message(text,error=false) {
  notice.textContent=text
  notice.hidden=!text
  notice.classList.toggle('error',error)
}
async function refresh(force=true) {
  const version=++refreshVersion
  const data=await api('state')
  if(version!==refreshVersion) return
  const changed=JSON.stringify(state)!==JSON.stringify(data)
  state=data
  if(force || changed) render()
}
const titles={menu:'Меню',cart:'Корзина',history:'Мои заказы',orders:'Заказы',stock:'Наличие',manage:'Редактор меню',settings:'Настройки'}
function render() {
  const name=state.user.name
  const role=roles[state.user.role]
  profile.innerHTML=`<span class="avatar" aria-hidden="true">${escape(Array.from(name || role || 'М')[0])}</span><span class="profile-text"><strong>${escape(name || role)}</strong>${name && name!==role ? `<small>${escape(role)}</small>` : ''}</span>`
  if(state.demo && !demoBox.children.length) demoBox.innerHTML='<label class="demo">Демо-режим <select id="demo-role"><option value="buyer">Покупатель</option><option value="seller">Продавец</option><option value="admin">Администратор</option></select></label>'
  const tabs=['menu','cart','history']
  if(state.user.role!=='buyer') tabs.push('orders','stock')
  if(state.user.role==='admin') tabs.push('manage','settings')
  nav.classList.toggle('buyer-nav', state.user.role==='buyer')
  if(!tabs.includes(page)) page='menu'
  const count=[...cart.values()].reduce((a,b)=>a+b,0)
  nav.innerHTML=tabs.map(tab=>`<button data-page="${tab}" ${tab===page?'aria-current="page"':''}>${titles[tab]}${tab==='cart' && count?` <span class="nav-count">${count}</span>`:''}</button>`).join('')
  screen.innerHTML=({menu:menuView,cart:cartView,history:()=>orderView(false),orders:()=>orderView(true),stock:stockView,manage:manageView,settings:settingsView})[page]()
  if(busy) screen.querySelectorAll('button[type=submit]').forEach(button=>button.disabled=true)
}
function menuView() {
  const groups = new Map()
  for (const item of state.menu) {
    if (!groups.has(item.category)) groups.set(item.category, [])
    groups.get(item.category).push(item)
  }
  const categories = [...groups.keys()]
  const visible = category && groups.has(category) ? [category] : categories
  const orders = state.orders.filter(active)
  return `<div class="menu-heading">
    <h1>Меню кофейни</h1>
    <p>Самовывоз из кофейни</p>
  </div>
  ${orders.length?`<aside class="active"><div><strong>Активные заказы</strong><p>${orders.map(order=>`№${order.id} · ${state.statuses[order.status]}`).join('<br>')}</p></div><button data-page="history">Открыть</button></aside>`:''}
  <div class="filters" role="group" aria-label="Категории меню">${['',...categories].map(value=>`<button data-category="${escape(value)}" aria-pressed="${value===category || (!value && !groups.has(category))}">${escape(value||'Всё меню')}</button>`).join('')}</div>
  <div class="menu-groups">${visible.map(value=>`<section class="menu-group">
    <h2>${escape(value || 'Без категории')}</h2>
    <div class="menu-items">${groups.get(value).map(menuItem).join('')}</div>
  </section>`).join('') || '<p>Здесь пока нет позиций.</p>'}</div>
  ${cart.size?`<div class="sticky"><button class="primary" data-page="cart"><span>Перейти в корзину</span><strong>${rub(cartTotal())} <span aria-hidden="true">→</span></strong></button></div>`:''}`
}
function menuItem(item) {
  return `<article class="product ${item.available?'':'unavailable'}">
    <h3><button class="product-open" data-details="${item.id}">
      <span class="product-cover">${item.photo_url?`<img src="${escape(item.photo_url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`:''}</span>
      <span class="product-name">${escape(item.name)}</span>
    </button></h3>
    <div class="product-foot"><strong class="price">${rub(item.price)}</strong>
      ${item.available?stepper(item.id,true):'<span class="muted">Сегодня нет</span>'}</div>
  </article>`
}
function openDetails(id) {
  const item=state.menu.find(item=>item.id===id)
  if(!item) return
  detailId=id
  detailContent.innerHTML=`
    ${item.photo_url?`<img class="detail-photo" src="${escape(item.photo_url)}" alt="${escape(item.name)}" referrerpolicy="no-referrer">`:''}
    <div class="detail-copy">
      <h2 id="product-title">${escape(item.name)}</h2>
      <p class="detail-description">${escape(item.description || 'Описание пока не добавлено.')}</p>
      <div class="detail-meta"><strong class="price">${rub(item.price)}</strong>
        ${item.prepaid?'<span class="tag">По предоплате</span>':''}
        ${item.available?'':'<span class="tag">Сегодня нет</span>'}</div>
    </div>`
  details.showModal()
}
details.addEventListener('close',()=>{
  screen.querySelector(`[data-details="${detailId}"]`)?.focus({preventScroll:true})
  detailId=null
})
details.addEventListener('click',event=>{
  if(event.target===details) details.close()
})
document.addEventListener('error',event=>{
  if(event.target.matches?.('.product-cover img, .detail-photo')) event.target.hidden=true
},true)
function stepper(id,menu=false) {
  const qty=cart.get(id)||0
  if(!qty && menu) return `<button class="add-item" data-change="1" data-id="${id}">Добавить</button>`
  return `<div class="step"><button aria-label="Уменьшить количество" data-change="-1" data-id="${id}">−</button><strong>${qty}</strong><button aria-label="Увеличить количество" data-change="1" data-id="${id}" ${qty>=99?'disabled':''}>+</button></div>`
}
function cartTotal() {
  return state.menu.reduce((total,item)=>total+item.price*(cart.get(item.id)||0),0)
}
function cartView() {
  if(!cart.size) return '<h1>Корзина</h1><div class="card empty"><h2>Корзина пока пуста</h2><button class="primary" data-page="menu">Открыть меню</button></div>'
  const items=[...cart].map(([id])=>({id,item:state.menu.find(item=>item.id===id)}))
  const prepaid=items.some(({item})=>item?.prepaid)
  const valid=items.every(({item})=>item?.available)
  return `<h1>Корзина</h1><div class="checkout"><div class="card">
  ${items.map(({id,item})=>`<div class="split row"><div><strong>${escape(item?.name||'Удалённая позиция')}</strong><p class="muted">${item?.available?rub(item.price):'Позиция недоступна'}</p></div>${item?.available?stepper(id):`<button data-remove-cart="${id}">Убрать</button>`}</div>`).join('')}
  <div class="split total"><strong>Итого</strong><strong>${rub(cartTotal())}</strong></div></div>
  <form class="card form" data-form="order"><h2>Оформление</h2>
  <label>Телефон для подтверждения<input name="phone" type="tel" autocomplete="tel" placeholder="+7 900 000-00-00" value="${escape(checkout.phone)}" required></label>
  <label>Когда приготовить<select name="mode"><option value="asap">Побыстрее</option><option value="time" ${checkout.mode==='time'?'selected':''}>Ко времени сегодня</option></select></label>
  <label id="time-field" ${checkout.mode==='time'?'':'hidden'}>Время по Владивостоку<input name="time" type="time" value="${escape(checkout.time)}" ${checkout.mode==='time'?'required':''}></label>
  ${prepaid?`<p class="payment">${state.paymentConfigured?'Для этого заказа нужна полная предоплата. Реквизиты появятся после оформления.':'Реквизиты для оплаты пока не заданы.'}</p>`:''}
  <button type="submit" class="primary" ${!valid||(prepaid&&!state.paymentConfigured)?'disabled':''}>Заказать · ${rub(cartTotal())}</button></form></div>`
}
function orderView(staff) {
  const orders=staff?state.staffOrders:state.orders
  const sorted=[...orders].sort((a,b)=>Number(active(b))-Number(active(a)) || b.id-a.id)
  return `<h1>${staff?'Заказы':'Мои заказы'}</h1><div class="stack">${sorted.map(order=>`
  <details class="card order" data-order="${order.id}" ${orderFocus===order.id || active(order) || (!staff && order.status==='completed' && !order.rating)?'open':''}>
    <summary><strong>Заказ №${order.id}</strong><span class="tag">${state.statuses[order.status]}</span></summary>
    <p class="muted">${escape(order.pickup)}${order.pickup.includes(':')?' · Владивосток':''}</p>
    ${order.lines.map(item=>`<div class="split row"><span>${escape(item.name)} × ${item.qty}</span><strong>${rub(item.qty*item.price)}</strong></div>`).join('')}
    <div class="split total"><strong>Итого</strong><strong>${rub(order.total)}</strong></div>
    ${staff?`<p><a class="phone" href="tel:${escape(order.phone.replace(/[^+\d]/g,''))}">Позвонить: ${escape(order.phone)}</a></p>`:''}
    ${order.payment?`<div class="payment"><strong>Предоплата · ${rub(order.total)}</strong><p>${escape(order.payment.bank)} · ${escape(order.payment.phone)}</p></div>`:''}
    ${staff ? statusActions(order):''}
    ${order.rating?`<p>Оценка заказа: <strong>${order.rating} из 5</strong></p>`:!staff&&order.status==='completed'?`<form class="form" data-form="rate" data-id="${order.id}"><label>Оцените заказ<select name="rating" required><option value="">Выберите оценку</option>${[1,2,3,4,5].map(n=>`<option>${n}</option>`).join('')}</select></label><button type="submit" class="primary">Сохранить оценку</button></form>`:''}
  </details>`).join('') || '<div class="card">Заказов пока нет.</div>'}</div>`
}
function statusActions(order) {
  const action={pending:['cooking',order.prepaid?'Оплата получена, начать готовить':'Подтвердить после звонка'],cooking:['ready','Готов к выдаче'],ready:['completed','Завершить заказ']}[order.status]
  return action?`<div class="actions"><button class="primary" data-status="${action[0]}" data-id="${order.id}" data-paid="${order.prepaid}">${action[1]}</button>
  ${order.status==='pending'?`<button data-status="cancelled" data-id="${order.id}">Отменить заказ</button>`:''}</div>`:''
}
function stockView() {
  return `<h1>Наличие сегодня</h1><p class="muted">Список обновляется в полночь по Владивостоку.</p><div class="card">${state.menu.map(item=>`<div class="split row"><strong>${escape(item.name)}</strong><button data-stock="${Number(!item.available)}" data-id="${item.id}">${item.available?'Убрать на сегодня':'Вернуть в наличие'}</button></div>`).join('')||'Меню пока пустое.'}</div>`
}
function manageView() {
  const item=state.menu.find(item=>item.id===editing)||{}
  return `<h1>Редактор меню</h1><div class="checkout"><form class="card form" data-form="menu" data-id="${item.id||''}">
    <h2>${item.id?'Изменить блюдо':'Новое блюдо'}</h2>
    <label>Название<input name="name" maxlength="90" value="${escape(item.name)}" required></label>
    <label>Категория<input name="category" maxlength="45" value="${escape(item.category)}" required></label>
    <label>Описание<textarea name="description" maxlength="300">${escape(item.description)}</textarea></label>
    <label>Ссылка на фото<input name="photo_url" type="url" maxlength="2048" placeholder="https://" value="${escape(item.photo_url)}"></label>
    <label>Цена в рублях<input name="price" type="number" min="1" max="100000" value="${item.price||''}" required></label>
    <label class="check"><input type="checkbox" name="prepaid" ${item.prepaid?'checked':''}>Требуется предоплата</label>
    <button class="primary" type="submit">Сохранить</button>${item.id?'<button type="button" data-edit="">Создать новое блюдо</button>':''}</form>
    <div class="card">${state.menu.map(item=>`<div class="row"><strong>${escape(item.name)} · ${rub(item.price)}</strong><div class="actions"><button data-edit="${item.id}">Изменить</button><button data-delete="${item.id}">Удалить</button></div></div>`).join('')||'Меню пока пустое.'}</div></div>`
}
function settingsView() {
  return `<h1>Настройки</h1><div class="checkout"><form class="card form" data-form="payment">
  <h2>Реквизиты для перевода</h2>
  <label>Телефон<input name="phone" type="tel" value="${escape(state.payment.phone)}" required></label>
  <label>Банк<input name="bank" maxlength="80" value="${escape(state.payment.bank)}" required></label>
  <button class="primary" type="submit">Сохранить реквизиты</button></form>
  <div class="card"><h2>Роли</h2><p class="muted">Пользователь появляется после запуска бота или открытия приложения.</p>
  ${state.users.map(user=>`<form class="row role" data-form="role" data-id="${escape(user.id)}">
    <strong>${escape(user.name||'Пользователь')}${user.username?' · @'+escape(user.username):''}</strong>
    <select name="role" aria-label="Роль пользователя">${Object.entries(roles).map(([id,label])=>`<option value="${id}" ${id===user.role?'selected':''}>${label}</option>`).join('')}</select>
    <button type="submit">Назначить</button></form>`).join('')}
  </div></div>`
}
function go(next) {
  const focusNav=nav.contains(document.activeElement)
  page=next
  message('')
  render()
  if(focusNav) nav.querySelector('[aria-current="page"]')?.focus({preventScroll:true})
  window.scrollTo(0,0)
}
async function mutate(endpoint,data,after) {
  if(busy) return
  busy=true
  message('')
  screen.querySelectorAll('button[type=submit]').forEach(button=>button.disabled=true)
  try {
    const result=await api(endpoint,data)
    after?.(result)
    await refresh()
    message(endpoint==='order'?'Заказ №'+result.id+' оформлен.':'Изменения сохранены.')
  } catch(error) {
    message(error.message,true)
    if(endpoint==='order') {
      try { await refresh() } catch {}
    }
  } finally {
    busy=false
    screen.querySelectorAll('button[type=submit][data-busy]').forEach(button=>button.disabled=false)
    if(page==='cart') {
      const button=screen.querySelector('button[type=submit]')
      if(button) button.disabled=[...cart.keys()].some(id=>!state.menu.find(item=>item.id===id)?.available) || (!state.paymentConfigured && state.menu.some(item=>item.prepaid && cart.has(item.id)))
    } else screen.querySelectorAll('button[type=submit]').forEach(button=>button.disabled=false)
  }
}
document.addEventListener('click',event=>{
  const button=event.target.closest('button')
  if(!button || !state || busy) return
  const d=button.dataset
  if(d.details) return openDetails(Number(d.details))
  if(d.page) return go(d.page)
  if(d.category!==undefined) {
    category=d.category
    render()
    screen.querySelector('.filters [aria-pressed="true"]')?.focus({preventScroll:true})
    return
  }
  if(d.change || d.removeCart) {
    const id=Number(d.id||d.removeCart)
    const qty=d.removeCart?0:Math.min(99,(cart.get(id)||0)+Number(d.change))
    if(qty>0) cart.set(id,qty)
    else cart.delete(id)
    requestId=''
    const restoreFocus=button===document.activeElement && !d.removeCart
    render()
    if(restoreFocus) {
      const controls=[...screen.querySelectorAll(`[data-change][data-id="${id}"]:not(:disabled)`)]
      const next=controls.find(control=>control.dataset.change===d.change) || controls[0]
      next?.focus({preventScroll:true})
    }
    return
  }
  if(d.status) {
    if(d.status==='cancelled'&&!window.confirm('Отменить заказ?')) return
    if(d.status==='cooking'&&d.paid==='1'&&!window.confirm('Деньги поступили на счёт?')) return
    return mutate('status',{id:Number(d.id),status:d.status,paid:d.paid==='1'},()=>{orderFocus=Number(d.id)})
  }
  if(d.stock!==undefined) return mutate('stock',{id:Number(d.id),available:d.stock==='1'})
  if(d.edit!==undefined) { editing=Number(d.edit)||null; render(); return window.scrollTo(0,0) }
  if(d.delete && window.confirm('Удалить блюдо из меню?')) return mutate('menu',{id:Number(d.delete),remove:true},()=>{if(editing===Number(d.delete)) editing=null})
})
document.addEventListener('input',event=>{
  const input=event.target
  if(input.closest('[data-form="order"]')) {
    if(checkout[input.name]!==input.value) requestId=''
    checkout[input.name]=input.value
    if(input.name==='mode') {
      const scheduled=input.value==='time'
      const field=document.querySelector('#time-field')
      field.hidden=!scheduled
      field.querySelector('input').required=scheduled
    }
  }
})
document.addEventListener('change',async event=>{
  if(event.target.id!=='demo-role' || busy) return
  demoRole=event.target.value
  cart.clear()
  requestId=''
  checkout={phone:'',mode:'asap',time:''}
  editing=null
  orderFocus=null
  message('')
  try { await refresh() } catch(error) { message(error.message,true) }
})
screen.addEventListener('submit',event=>{
  event.preventDefault()
  const form=event.target
  const data=Object.fromEntries(new FormData(form))
  const type=form.dataset.form
  const id=form.dataset.id
  if(type==='order') {
    requestId ||= crypto.randomUUID()
    return mutate('order',{requestId,phone:data.phone,time:data.mode==='time'?data.time:'',items:[...cart].map(([id,qty])=>({id,qty}))},result=>{
      cart.clear()
      requestId=''
      orderFocus=result.id
      page='history'
      window.scrollTo(0,0)
    })
  }
  if(type==='rate') return mutate('rate',{id:Number(id),rating:Number(data.rating)})
  if(type==='menu') return mutate('menu',{...data,id:Number(id),price:Number(data.price),prepaid:data.prepaid==='on'},()=>{editing=null;category=''})
  if(type==='payment') return mutate('payment',data)
  if(type==='role') return mutate('role',{...data,id})
})
refresh().catch(error=>{
  screen.innerHTML='<h1>Кофейня «МАК»</h1><p>Меню доступно через Telegram.</p>'
  message(error.message,true)
})
setInterval(()=>{
  if(!state || busy || document.hidden || !['menu','history','orders','stock'].includes(page) || screen.contains(document.activeElement) && document.activeElement.matches('select,input')) return
  refresh(false).catch(()=>{})
},7000)
