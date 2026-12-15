import {createFileRoute,Link,Outlet,useLocation} from '@tanstack/react-router'
import {QueryClientProvider} from '@tanstack/react-query'
import {queryClient} from '../lib/store'
import {FloatingAdd,ResourceProvider} from '../components'
import {SessionGate} from '../components/SessionGate'
import {PlanningProvider} from '../components/Planning'
import {AppTopNav} from '../components/AppTopNav'
import {configureMealsRefresh,MealsRefresh} from '../components/meals/useMealsRefresh'
import {establishDataSession} from '../lib/loading'
import * as stylex from '@stylexjs/stylex'
const styles=stylex.create({frame:{maxWidth:'760px',marginInline:'auto',padding:'24px 22px 140px'},today:{paddingTop:'16px'},meals:{maxWidth:'1280px'}})
// SPA's document is prerendered; identity and private state are strictly browser-owned.
export const Route=createFileRoute('/_app')({ssr:false,beforeLoad:async()=>{const bootstrap=await establishDataSession();if(bootstrap.ready)configureMealsRefresh(queryClient);return bootstrap},component:AuthenticatedLayout})
function AuthenticatedLayout(){const bootstrap=Route.useRouteContext();const location=useLocation();const isWeek=location.pathname==='/week';const showAdd=location.pathname==='/'||isWeek;return <QueryClientProvider client={queryClient}><SessionGate bootstrap={bootstrap}><MealsRefresh/><PlanningProvider><ResourceProvider><div {...stylex.props(styles.frame,location.pathname==='/'&&styles.today,location.pathname==='/meals/sql'&&styles.meals)}>{!showAdd&&!location.pathname.startsWith('/meals')&&<AppTopNav key={location.pathname}/>}<main id="main-content"><Outlet/></main><AppNavigation meals={location.pathname.startsWith('/meals')} /></div>{showAdd&&<FloatingAdd kind={isWeek?'outcome':'task'}/>}</ResourceProvider></PlanningProvider></SessionGate></QueryClientProvider>}

function AppNavigation({meals}:{meals:boolean}){
 const {pathname,search}=useLocation()
 const current='view' in search?search.view:undefined
 return <nav aria-label="Main navigation" className="micro-app-nav">
  {meals?<>{(['plan','inventory','shop'] as const).map((view,i)=>{
   const selected=pathname==='/meals'&&(current??'plan')===view
   return <div className="app-nav-slot" key={view}><Link to="/meals" search={{view}} aria-current={selected?'page':undefined} data-current={selected} activeOptions={{exact:true,explicitUndefined:true}}>{['Plan','Inventory','Shop'][i]}</Link></div>
  })}</>:
  <><div className="app-nav-slot"><Link to="/" activeOptions={{exact:true}}>Today</Link></div><div className="app-nav-slot"><Link to="/week" search={{week:'this'}} activeOptions={{includeSearch:false}}>Week</Link></div><div className="app-nav-slot" aria-hidden="true"/></>}
 </nav>
}
