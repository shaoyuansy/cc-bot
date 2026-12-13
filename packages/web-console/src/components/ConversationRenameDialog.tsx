import {useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent} from 'react';
import {RiCloseLine} from '@remixicon/react';
import {api, ApiError, type Conversation} from '../api';
import {BoardSelect} from './BoardSelect';
import {Button, IconButton} from './BoardPrimitives';

type RenameTarget=Pick<Conversation,'id'|'name'|'customName'>;
const typeLabel=(type?:string|null)=>type==='chat-room'?'群聊':type==='chat'?'单聊':'';

export function ConversationRenameDialog({item, choices, title='编辑设置', trigger, onClose, onSaved}: {
  item: RenameTarget;
  // 一个渠道下有多个会话（如飞书的单聊与群聊）时先选会话；只有一个会话时不显示选择。
  choices?: (RenameTarget & Pick<Conversation,'type'>)[];
  title?: string;
  trigger: HTMLButtonElement;
  onClose: () => void;
  onSaved: () => void;
}) {
  const titleId=useId(), fieldId=useId(), selectId=useId();
  const dialog=useRef<HTMLDialogElement>(null), input=useRef<HTMLInputElement>(null);
  const working=useRef(false), composing=useRef(false), mounted=useRef(false);
  const [selectedId,setSelectedId]=useState(item.id);
  const selected=choices?.find(choice=>choice.id===selectedId)??item;
  const [name,setName]=useState(item.name), [busy,setBusy]=useState(false), [error,setError]=useState(''), [stale,setStale]=useState(false);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[]);
  useLayoutEffect(()=>{
    const element=dialog.current;
    element?.showModal();
    input.current?.select();
    return ()=>{
      if(element?.open)element.close();
      if(trigger.isConnected)trigger.focus({preventScroll:true});
    };
  },[trigger]);
  const submit=async(event:FormEvent)=>{
    event.preventDefault();
    if(working.current||composing.current||stale)return;
    const value=name.trim();
    if(!value||value.length>80){setError('请输入 1 至 80 个字符的会话名称。');input.current?.focus();return}
    if(value===selected.name){onClose();return}
    working.current=true;setBusy(true);setError('');
    try{
      const result=await api<{id:string;name:string}>(`/conversations/${encodeURIComponent(selected.id)}/name`,{method:'PATCH',body:{name:value,expectedName:selected.customName??null}});
      if(result.id!==selected.id||result.name!==value)throw new Error('INVALID_RESPONSE');
      if(mounted.current)onSaved();
    }catch(problem){
      if(!mounted.current)return;
      if(problem instanceof ApiError&&problem.code==='CONVERSATION_NAME_CONFLICT'){setStale(true);setError('会话名称已在别处更新。请关闭后重新打开。');}
      else if(problem instanceof ApiError&&problem.code==='CONVERSATION_NAME_INVALID')setError('名称含有不能使用的内容，请修改后保存。');
      else setError('未能确认是否保存。可以核对列表，或用同一名称重试。');
    }finally{working.current=false;if(mounted.current)setBusy(false)}
  };
  return <dialog ref={dialog} className="channel-create-dialog conversation-rename-dialog" aria-labelledby={titleId}
    onCancel={event=>{event.preventDefault();if(!working.current)onClose()}}>
    <header className="channel-create-heading"><h2 id={titleId}>{title}</h2>
      <IconButton label={`关闭${title}`} disabled={busy} onClick={onClose}><RiCloseLine size={19}/></IconButton>
    </header>
    <form className="channel-create-body" onSubmit={submit}
      onCompositionStart={()=>{composing.current=true}} onCompositionEnd={()=>{composing.current=false}}
      onKeyDown={event=>{if(event.key==='Enter'&&(composing.current||event.nativeEvent.isComposing||event.nativeEvent.keyCode===229))event.preventDefault()}}>
      {choices&&<div className="channel-create-field">
        <label htmlFor={selectId}>会话</label>
        <BoardSelect id={selectId} value={selected.id} disabled={busy} onChange={event=>{const next=choices.find(choice=>choice.id===event.target.value);if(!next)return;setSelectedId(next.id);setName(next.name);setStale(false);setError('')}}>
          {choices.map(choice=><option key={choice.id} value={choice.id}>{`${choice.name||'未命名会话'}${typeLabel(choice.type)?` · ${typeLabel(choice.type)}`:''}`}</option>)}
        </BoardSelect>
      </div>}
      <div className="channel-create-field">
        <label htmlFor={fieldId}>会话名称</label>
        <input ref={input} id={fieldId} value={name} maxLength={80} autoFocus disabled={busy} autoComplete="off"
          aria-describedby={error?fieldId+'-error':undefined}
          onChange={event=>{setName(event.target.value);if(!stale)setError('')}} />
        {error&&<p className="field-error" role="alert" id={fieldId+'-error'}>{error}</p>}
      </div>
      <div className="channel-create-actions">
        <Button type="submit" variant="primary" busy={busy} disabled={stale}>保存</Button>
        <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
      </div>
    </form>
  </dialog>;
}
