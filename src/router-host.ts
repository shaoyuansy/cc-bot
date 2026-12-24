import type { RouterShadowCoordinator, ShadowDelta } from "./router-shadow.ts";
export type RouterRunner = { send(message: unknown, synthetic?: boolean, uuid?: string, shouldQuery?: boolean): void; close(): void };
export class RouterHost {
  #active: RouterRunner; #session: string; #shadow: RouterShadowCoordinator; #sequence=0; #draining=false;
  constructor(active:RouterRunner, session:string, shadow:RouterShadowCoordinator){this.#active=active;this.#session=session;this.#shadow=shadow;}
  get session(){return this.#session;}
  enqueue(message:unknown){this.#sequence++; if(this.#draining){this.#shadow.append({sequence:this.#sequence,payload:message}); return;} this.#active.send(message);}
  beginShadow(){if(this.#draining)return false; this.#draining=true; this.#shadow.begin(this.#session,this.#sequence); return true;}
  completeShadow(successor:string,summary:string){return this.#shadow.ready(successor,summary);}
  swap(successor:RouterRunner){const result=this.#shadow.swap(this.#session,this.#draining && false); if(!result)return false; const old=this.#active; this.#active=successor; this.#session=result.successor; this.#draining=false; for(const delta of result.deltas)this.#active.send(delta.payload,true,undefined,false); old.close(); return true;}
  failShadow(){this.#shadow.reset();this.#draining=false;}
}
