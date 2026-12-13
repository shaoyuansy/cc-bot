import {useState} from 'react';
import {RiInbox2Line} from '@remixicon/react';
import {dateTime, useResource} from '../hooks';

type Status = 'processing' | 'waiting';
const statusText: Record<Status,string> = {processing:'处理中', waiting:'排队中'};
const kinds: Record<string,string> = {'ledger-gap':'账本断点', reminder:'跟进提醒', message:'新消息',
  'task-result':'执行结果', 'lookup-result':'查询结果', 'review-result':'复查结果', audit:'账本检查', other:'收件箱事项'};
type InboxItem = {id:string; createdAt:string; status:Status; kind:string; title?:string; taskId?:string};
type Inbox = {items:InboxItem[]; counts:Record<Status,number>; total:number; nextOffset:number|null};

export function RouterInboxCard() {
  const [expanded,setExpanded]=useState(false);
  const [status,setStatus]=useState<Status|null>(null);
  const [offset,setOffset]=useState(0);
  const limit=expanded?10:3;
  const {data,error,refresh}=useResource<Inbox>(`/router/inbox-summary?offset=${offset}&limit=${limit}&status=${status??'queue'}`,15000,{pauseWhenHidden:true,quiet:true});
  const counts=data?.counts;
  const active=counts?counts.processing+counts.waiting:0;
  return <section className="rail-section router-inbox-card" aria-label="收件箱 · 未处理完">
    <div className="rail-section-title"><h3><RiInbox2Line size={16} aria-hidden="true"/>收件箱</h3>
      {!error&&data&&<span className="router-inbox-count">{active}</span>}
    </div>
    {error?<div className="router-inbox-footer"><span>收件箱读取失败</span><button type="button" onClick={refresh}>重试</button></div>
      :!data?<p className="rail-empty" role="status">正在读取收件箱…</p>
      :<>
        {counts&&<div className="router-inbox-filters" aria-label="按收件状态查看">
          {(['processing','waiting'] as const).map(key=><button type="button" key={key} aria-pressed={status===key}
            className={`router-inbox-status is-${key}`} onClick={()=>{setStatus(status===key?null:key);setOffset(0)}}>
            <span className="router-inbox-state-label">{statusText[key]}</span> <strong>{counts[key]}</strong>
          </button>)}
        </div>}
        {data.items.length ? <ul className="router-inbox-items">{data.items.map(item=>{
          const kind=kinds[item.kind]??kinds.other;
          const title=item.title||kind;
          return <li key={item.id} className={`is-${item.status}`}>
            {item.taskId?<a href={`#/tasks/${encodeURIComponent(item.taskId)}`} title={title}>{title}</a>
              :<strong title={title}>{title}</strong>}
            <div className="router-inbox-meta"><span className="router-inbox-state-label">{statusText[item.status]}</span><span className="router-inbox-kind">{kind}</span><time dateTime={item.createdAt} title={dateTime(item.createdAt,false,true)}>{dateTime(item.createdAt)}</time></div>
          </li>;
        })}</ul> : <p className="rail-empty">{offset?'此页事项已处理':status?'没有此类事项':'当前没有待处理事项'}</p>}
        {(expanded||data.nextOffset!==null)&&<div className="router-inbox-footer">
          <button type="button" aria-expanded={expanded} onClick={()=>{setExpanded(!expanded);setOffset(0)}}>{expanded?'收起':'展开更多'}</button>
          {expanded&&<div className="router-inbox-pages">
            {offset>0&&<button type="button" onClick={()=>setOffset(Math.max(0,offset-limit))}>上一页</button>}
            {data.nextOffset!==null&&<button type="button" onClick={()=>setOffset(data.nextOffset??0)}>下一页</button>}
          </div>}
        </div>}
      </>}
  </section>;
}
