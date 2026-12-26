import { EventEmitter } from 'node:events';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { encodeFrame, FrameDecoder } from '../../scripts/shared-source.mjs';

const scenario=process.env.OLLAMA_FIXTURE;
childProcess.spawn=()=>{
  const stdout=new EventEmitter();
  const child=Object.assign(new EventEmitter(),{pid:123,exitCode:null,signalCode:null,stdout});
  const deliver=msg=>stdout.emit('data',encodeFrame({jsonrpc:'2.0',...msg}));
  child.stdin={
    write(frame){
      const [{id,method,params,jsonrpc}]=new FrameDecoder().push(frame);
      const reject = (code, message) => deliver({ id, error: { code, message } });
      if (jsonrpc !== '2.0' || !Number.isSafeInteger(id)) return reject(-32600, 'invalid request');
      if(method==='health') return deliver({id,result:{backends:[]}});
      if (!['translate','translate.stream'].includes(method)) return reject(-32601, 'unknown method');
      if (params?.backend && params.backend !== 'ollama') return reject(-32007, 'unconfigured backend');
      const texts = ['Open source software has changed the world.', 'Please translate this sentence.'];
      if (params?.backend !== 'ollama' || params.source !== 'English' || params.target !== 'Chinese' ||
          (method === 'translate' ? JSON.stringify(params.texts) !== JSON.stringify(texts) :
            params.text !== 'Good morning, my friend.')) return reject(-32602, 'wrong fixture parameters');
      if(scenario===`${method}-rpc`) return deliver({id,error:{code:-32003,message:'fixture'}});
      if(method==='translate') {
        const translations=({'translate-blank':[' ',' '],'translate-type':[1,2],'translate-count':['a']})[scenario]??['a','b'];
        return deliver({id,result:{translations}, ...(scenario === 'translate-both' ? {error:null} : {})});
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
