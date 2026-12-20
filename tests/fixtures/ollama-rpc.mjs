import { EventEmitter } from 'node:events';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { encodeFrame, FrameDecoder } from '../../src/shared/nativeFrames.ts';

const scenario=process.env.OLLAMA_FIXTURE;
childProcess.spawn=()=>{
  const stdout=new EventEmitter();
  const child=Object.assign(new EventEmitter(),{pid:123,exitCode:null,signalCode:null,stdout});
  const deliver=msg=>stdout.emit('data',encodeFrame({jsonrpc:'2.0',...msg}));
  child.stdin={
    write(frame){
      const [{id,method}]=new FrameDecoder().push(frame);
      if(method==='health') return deliver({id,result:{backends:[]}});
      if(scenario===`${method}-rpc`) return deliver({id,error:{code:-32003,message:'fixture'}});
      if(method==='translate') {
        const translations=({'translate-blank':[' ',' '],'translate-type':[1,2],'translate-count':['a']})[scenario]??['a','b'];
        return deliver({id,result:{translations}});
      }
      if(scenario!=='stream-missing') deliver({method:'translate.delta',params:{id,delta:'final'}});
      const translation=({'stream-blank':'  ','stream-type':['final'],'stream-mismatch':'other'})[scenario]??'final';
      deliver({id,result:{translation}});
      if(scenario==='stream-late') deliver({method:'translate.delta',params:{id,delta:'late'}});
    },
    end(){child.exitCode=0;child.emit('exit');child.emit('close');},
  };
  return child;
};
syncBuiltinESMExports();
