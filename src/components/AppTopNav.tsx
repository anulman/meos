import {Link,useLocation} from '@tanstack/react-router'
import {useEffect,useId,useRef,useState,type ReactNode} from 'react'

export function AppTopNav({left,children}:{left?:ReactNode;children?:ReactNode}){
 return <header className="app-top-nav">
  <div className="app-top-side">{left}</div>
  <div className="app-top-center">{children}</div>
  <div className="app-top-side app-top-right">
   <AppSettings />
  </div>
 </header>
}

export function AppSettings(){
 const {pathname}=useLocation()
 const [open,setOpen]=useState(false)
 const panelId=useId()
 const settings=useRef<HTMLDivElement>(null)
 const trigger=useRef<HTMLButtonElement>(null)
 const meals=pathname.startsWith('/meals')
 useEffect(()=>{
  if(!open)return
  const dismiss=(event:PointerEvent)=>{if(!settings.current?.contains(event.target as Node))setOpen(false)}
  const escape=(event:KeyboardEvent)=>{
   if(event.key!=='Escape')return
   setOpen(false)
   trigger.current?.focus()
  }
  document.addEventListener('pointerdown',dismiss)
  document.addEventListener('keydown',escape)
  return ()=>{
   document.removeEventListener('pointerdown',dismiss)
   document.removeEventListener('keydown',escape)
  }
 },[open])

 return <div ref={settings} className="app-settings">
    <button ref={trigger} type="button" className="quiet-action" aria-expanded={open} aria-controls={panelId} onClick={()=>setOpen(!open)}>MeOS<span aria-hidden="true">{open?'▴':'▾'}</span></button>
    <nav id={panelId} aria-label="MeOS options" hidden={!open} onBlur={event=>{if(!settings.current?.contains(event.relatedTarget))setOpen(false)}}>
     {(!meals||pathname==='/meals/sql')&&<Link to="/meals" onClick={()=>setOpen(false)}>Meals</Link>}
     {(meals||pathname==='/settings')&&<Link to="/" onClick={()=>setOpen(false)}>Calendar</Link>}
     <Link to="/settings" onClick={()=>setOpen(false)}>Settings</Link>
     {pathname!=='/meals/sql'&&<Link className="app-settings-secondary" to="/meals/sql" onClick={()=>setOpen(false)}>Browse meal tables</Link>}
    </nav>
   </div>
}

export function AppDateRow({notes,children,previous,next}:{notes?:ReactNode;children:ReactNode;previous?:ReactNode;next?:ReactNode}){
 return <div className="app-date-row">
  <div className="app-date-side app-date-left">{notes}{previous}</div>
  <p className="day-label">{children}</p>
  <div className="app-date-side app-date-right">{next}</div>
 </div>
}
