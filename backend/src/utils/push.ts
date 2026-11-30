import webpush from 'web-push';
import { pool } from '../db';
import { env } from '../config/env';
import { logger } from '../logger';

let configured=false;
let running=false;
function configure(){
 if(configured)return;
 if(!env.VAPID_PUBLIC_KEY||!env.VAPID_PRIVATE_KEY){
  logger.warn('Web Push is disabled: VAPID public/private keys are not configured');
  configured=true;return;
 }
 webpush.setVapidDetails(env.VAPID_SUBJECT,env.VAPID_PUBLIC_KEY,env.VAPID_PRIVATE_KEY);
 configured=true;
}
export async function processPushQueue():Promise<void>{
 if(running)return;
 configure();
 if(!env.VAPID_PUBLIC_KEY||!env.VAPID_PRIVATE_KEY)return;
 running=true;
 try{
  const batch=await pool.query(
   `UPDATE push_notification_queue q
    SET status='processing',attempts=attempts+1
    WHERE q.id IN (
      SELECT id FROM push_notification_queue
      WHERE status IN ('pending','failed') AND attempts<5
      ORDER BY queued_at ASC LIMIT 50 FOR UPDATE SKIP LOCKED
    )
    RETURNING q.id AS queue_id,q.notification_id`);
  const details=await pool.query(
   `SELECT n.id AS notification_id,n.user_id,u.role AS user_role,n.notification_type,n.payload,q.id AS queue_id
    FROM push_notification_queue q JOIN notifications n ON n.id=q.notification_id JOIN users u ON u.id=n.user_id
    WHERE q.id=ANY($1::uuid[])`,
   [batch.rows.map(x=>x.queue_id)]);
  for(const item of details.rows){
   try{
    const subscriptions=await pool.query(
     'SELECT id,endpoint,p256dh,auth FROM push_subscriptions WHERE user_id=$1',
     [item.user_id]);
    const payload=JSON.stringify({
     title:String(item.notification_type||'ROSCA Thrift').replace(/[._]/g,' '),
     body:String((item.payload||{}).message||(item.payload||{}).body||'You have a new ROSCA update.'),
     notificationId:item.notification_id,
     url:item.user_role==='SUPER_ADMIN'?'/super-admin/dashboard.html':item.user_role==='BRANCH_ADMIN'?'/branch/dashboard.html':'/saver/dashboard.html'
    });
    let deliveryFailure:string|null=null;
    for(const sub of subscriptions.rows){
     try{
      await webpush.sendNotification({endpoint:sub.endpoint,keys:{p256dh:sub.p256dh,auth:sub.auth}},payload,{TTL:60*60});
     }catch(error:any){
      const code=error?.statusCode;
      if(code===404||code===410){
       await pool.query('DELETE FROM push_subscriptions WHERE id=$1',[sub.id]);
      }else{
       deliveryFailure=error instanceof Error?error.message:'Web Push delivery failed';
       logger.warn({subscriptionId:sub.id,statusCode:code,error:String(error)},'Web Push delivery failed');
      }
     }
    }
    if(deliveryFailure)throw new Error(deliveryFailure);
    await pool.query("UPDATE push_notification_queue SET status='sent',processed_at=NOW(),last_error=NULL WHERE id=$1",[item.queue_id]);
   }catch(error){
    await pool.query(
     "UPDATE push_notification_queue SET status=CASE WHEN attempts>=5 THEN 'failed' ELSE 'pending' END,last_error=$2 WHERE id=$1",
     [item.queue_id,error instanceof Error?error.message:String(error)]);
   }
  }
 }catch(error){logger.error({error},'Push notification queue processing failed');}
 finally{running=false;}
}
