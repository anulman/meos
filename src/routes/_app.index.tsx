import {startRouteReads} from '../lib/loading'
import {relativeDay} from '../lib/relative-day'
import {createFileRoute} from '@tanstack/react-router'
import {PlannerAgenda,PeriodNotesButton} from '../components/Planning'
import {usePlannerClock} from '../lib/planner-clock'
import {useState} from 'react'
import {AppDateRow,AppTopNav} from '../components/AppTopNav'
import {addDays,dayPeriod} from '../lib/dates'
export const Route=createFileRoute('/_app/')({loader:({context})=>{if(context.ready)startRouteReads('today')},component:Today})
function Today(){
 const [selectedDay,setSelectedDay]=useState<string|null>(null)
 const clock=usePlannerClock()
 const day=selectedDay??clock.today;const period=dayPeriod(day)
 const isToday=day===clock.today
 const date=new Intl.DateTimeFormat('en',{weekday:'long',month:'short',day:'numeric',timeZone:'UTC'}).format(new Date(day+'T12:00:00Z')).replace(',', '')
 const moveDay=(offset:number)=>setSelectedDay(current=>{const next=addDays(current??clock.today,offset);return next===clock.today?null:next})
 return <div className="today-view">
  <AppTopNav left={!isToday&&<button type="button" className="quiet-action" onClick={()=>setSelectedDay(null)}><span aria-hidden="true">↪️</span> Today</button>}>
   <div className="day-title">
    <div><PeriodNotesButton kind="day" period={period} icon/></div>
    <h1 aria-live="polite">{relativeDay(day,clock.today)}</h1>
    <div aria-hidden="true"/>
   </div>
   <AppDateRow
    previous={<button type="button" className="app-date-arrow" aria-label="Previous day" onClick={()=>moveDay(-1)}><span aria-hidden="true">👈</span></button>}
    next={<button type="button" className="app-date-arrow" aria-label="Next day" onClick={()=>moveDay(1)}><span aria-hidden="true">👉</span></button>}>
    {date}
   </AppDateRow>
  </AppTopNav>
  <PlannerAgenda period={period} compact/>
 </div>
}
