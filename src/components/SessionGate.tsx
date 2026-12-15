// SPDX-License-Identifier: Apache-2.0
import {useEffect,useRef,useState,type ReactNode} from 'react'
import {getConfig} from '../lib/config'
import {loadSession,fenceSession,session,announceSessionChange} from '../lib/backend/session'
import {clearRepository,preferencesOptions} from '../lib/backend/ui-repository'
import {queryClient} from '../lib/store'
import {endDataSession,type SharedPreferences} from '../lib/loading'
import {useQuery} from '@tanstack/react-query'
import {startLiveSync} from '../lib/live-sync'
import {PlannerClockProvider} from '../lib/planner-clock'
export function SessionGate({children,bootstrap}:{children:ReactNode;bootstrap:{ready:boolean;error?:string;preferences?:SharedPreferences}}){
 const [state,setState]=useState<'loading'|'login'|'ready'>(bootstrap.ready?'ready':'login'),[error,setError]=useState(bootstrap.error??'')
 const [signingIn,setSigningIn]=useState(false),signInFlight=useRef(false)
 const [updatesUnavailable,setUpdatesUnavailable]=useState(false)
 const {data:prefs}=useQuery({...preferencesOptions,enabled:state==='ready'&&!getConfig().demo})
 const preferences=prefs??bootstrap.preferences??{timezone:getConfig().timezone,weekStartsOn:1 as const}
 async function boot(){window.location.reload()}
 useEffect(()=>{
  if(getConfig().demo||state!=='ready')return
  const sync=startLiveSync(setUpdatesUnavailable)
  const ended=()=>{setState('login');endDataSession();window.location.reload()}
  const verify=()=>{if(session)void loadSession().then(()=>{sync.refresh()}).catch(()=>{setState('login');endDataSession();setError('Session unavailable. Retry connection.')})}
  const visible=()=>{if(document.visibilityState==='visible')verify()}
  document.addEventListener('visibilitychange',visible)
  window.addEventListener('focus',verify);window.addEventListener('meos-session-ended',ended)
  void navigator.serviceWorker?.getRegistrations().then(async registrations=>{if(registrations.length){await Promise.all(registrations.map(registration=>registration.unregister()));window.location.reload()}})
  return()=>{sync.stop();document.removeEventListener('visibilitychange',visible);window.removeEventListener('focus',verify);window.removeEventListener('meos-session-ended',ended)}
 },[state])
 if(state==='loading')return <p role="status">Opening your space…</p>
 if(state==='login'&&getConfig().accessGated)return <main className="settings-card"><h1>Connecting to MeOS</h1><p role="alert">Your access is verified outside MeOS. The app connection is temporarily unavailable.</p><button onClick={()=>void boot()}>Retry connection</button></main>
 if(state==='login')return <main className="settings-card"><h1>Sign in to MeOS</h1><form onSubmit={async e=>{e.preventDefault();if(signInFlight.current)return;signInFlight.current=true;setSigningIn(true);setError('');const form=new FormData(e.currentTarget);try{const response=await fetch('/api/auth/v1/login',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({email:String(form.get('email')),password:String(form.get('password'))}),credentials:'same-origin'});if(!response.ok)throw Error(response.status===400||response.status===401?'Sign-in failed. Check your email and password.':'Could not sign in right now. Try again.');announceSessionChange();window.location.reload()}catch(e){signInFlight.current=false;setSigningIn(false);setError(e instanceof Error?e.message:'Could not sign in right now. Try again.')}}}><label>Email<input type="email" name="email" required autoComplete="username"/></label><label>Password<input type="password" name="password" required autoComplete="current-password"/></label><button disabled={signingIn}>{signingIn?'Signing in…':'Sign in'}</button></form>{error&&<p role="alert">{error}</p>}<button onClick={()=>void boot()}>Retry connection</button></main>
 return <PlannerClockProvider initialPreferences={{...preferences,weekStartsOn:preferences.weekStartsOn as 0|1}}>{!getConfig().demo&&!getConfig().accessGated&&<button className="quiet-action" onClick={async()=>{try{const response=await fetch('/api/meos/auth/logout',{method:'POST',headers:{'X-CSRF-Token':session?.csrf??''},credentials:'same-origin'});if(!response.ok)throw Error('Sign-out failed. Try again.');announceSessionChange();fenceSession();clearRepository();await queryClient.cancelQueries();queryClient.clear();window.location.reload()}catch(e){setError(String(e))}}}>Sign out</button>}{error&&<p role="alert">{error}</p>}{updatesUnavailable&&<p role="status">Updates temporarily unavailable. Reconnecting…</p>}{children}</PlannerClockProvider>
}
