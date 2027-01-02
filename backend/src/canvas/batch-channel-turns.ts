/** Group-aware dispatch gate before channel slots. Foreign waiters must not occupy
 * every channel slot while the active batch needs a slot for its next segment.
 * Already-started single jobs drain normally. Same-group children keep their
 * ordinary channel concurrency limit. */
type Waiter={group?:string;resolve:(release:()=>void)=>void};
class Lane {
    owner?:string;
    active=0;
    queue:Waiter[]=[];
    groups=new Set<string>();
    pump(){
        if(this.owner){
            for(const w of [...this.queue])if(w.group===this.owner)this.grant(w);
            return;
        }
        while(this.queue.length){
            const next=this.queue[0];
            if(next.group&&this.groups.has(next.group)){
                if(this.active)return;
                this.owner=next.group;this.grant(next);this.pump();return;
            }
            this.grant(next);
        }
    }
    grant(w:Waiter){
        this.queue.splice(this.queue.indexOf(w),1);this.active++;
        let released=false;
        w.resolve(()=>{if(released)return;released=true;this.active--;this.pump();});
    }
    take(group?:string){
        return new Promise<()=>void>(resolve=>{this.queue.push({group,resolve});this.pump();});
    }
    close(group:string){this.groups.delete(group);if(this.owner===group)this.owner=undefined;this.pump();}
}
const lanes=new Map<string,Lane>();
function lane(base:string){
    const key=base.trim().replace(/\/+$/,"").replace(/\/v1$/i,"").replace("://localhost:","://127.0.0.1:");
    let l=lanes.get(key);if(!l){l=new Lane();lanes.set(key,l);}return l;
}
export function registerBatchChannel(base:string,group:string){
    const l=lane(base);l.groups.add(group);return ()=>l.close(group);
}
export async function withBatchChannel<T>(base:string|undefined,group:string|undefined,fn:()=>Promise<T>):Promise<T>{
    if(!base||!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/v1)?\/?$/.test(base))return fn();
    const l=lane(base);const release=await l.take(group);
    try{return await fn();}finally{release();}
}
