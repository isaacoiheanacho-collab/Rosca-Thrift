import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../db';
import { AppError } from '../../errors/AppError';
import { requireAuth } from '../auth/auth.middleware';

const router = Router();
const voteSchema = z.object({ vote: z.enum(['continue','end']) }).strict();
const asyncRoute = (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => { void fn(req, res).catch(next); };

router.get('/:tenantId', requireAuth, asyncRoute(async (req, res) => {
  const tenantId = z.string().uuid().parse(req.params.tenantId);
  const result = await pool.query(
    `SELECT t.id, t.status, t.renewal_deadline_at, t.renewed_to_tenant_id,
            tm.id AS current_member_id,
            COALESCE(v.vote, NULL) AS my_vote,
            (SELECT COUNT(*)::int FROM tenant_members m
             WHERE m.tenant_id=t.id AND m.registration_status='registered') AS eligible_members,
            (SELECT COUNT(*)::int FROM tenant_renewal_votes rv WHERE rv.tenant_id=t.id) AS votes_cast
     FROM tenants t
     JOIN tenant_members tm ON tm.tenant_id=t.id AND tm.user_id=$2
       AND tm.registration_status='registered'
     LEFT JOIN tenant_renewal_votes v ON v.tenant_id=t.id AND v.user_id=$2
     WHERE t.id=$1`,
    [tenantId, req.auth!.userId],
  );
  if (!result.rowCount && req.auth!.role !== 'SUPER_ADMIN') {
    throw new AppError({code:'TENANT_FORBIDDEN',httpStatus:403,message:'You cannot view renewal voting for this circle'});
  }
  if (!result.rowCount) {
    const adminView=await pool.query(
      `SELECT id,status,renewal_deadline_at,renewed_to_tenant_id,
              (SELECT COUNT(*)::int FROM tenant_members m WHERE m.tenant_id=tenants.id AND m.registration_status='registered') AS eligible_members,
              (SELECT COUNT(*)::int FROM tenant_renewal_votes rv WHERE rv.tenant_id=tenants.id) AS votes_cast
       FROM tenants WHERE id=$1`,[tenantId]);
    if (!adminView.rowCount) throw new AppError({code:'TENANT_NOT_FOUND',httpStatus:404,message:'Circle group not found'});
    res.json({ok:true,data:adminView.rows[0]});
    return;
  }
  res.json({ok:true,data:result.rows[0]});
}));

router.post('/:tenantId/vote', requireAuth, asyncRoute(async (req, res) => {
  const tenantId=z.string().uuid().parse(req.params.tenantId);
  const input=voteSchema.parse(req.body);
  const outcome=await withTransaction(async tx=>{
    const locked=await tx.query<{
      id:string;branch_id:string;configuration_id:string;capacity:number;status:string;
      renewal_deadline_at:Date|null;
    }>('SELECT id,branch_id,configuration_id,capacity,status,renewal_deadline_at FROM tenants WHERE id=$1 FOR UPDATE',[tenantId]);
    const tenant=locked.rows[0];
    if(!tenant) throw new AppError({code:'TENANT_NOT_FOUND',httpStatus:404,message:'Circle group not found'});
    if(tenant.status!=='renewal_voting') throw new AppError({code:'RENEWAL_NOT_OPEN',httpStatus:409,message:'This circle is not currently accepting renewal votes'});
    if(tenant.renewal_deadline_at && tenant.renewal_deadline_at.getTime()<Date.now()){
      await tx.query("UPDATE tenants SET status='ended' WHERE id=$1",[tenantId]);
      await tx.query(
        `INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state)
         VALUES($1,$2,$3,'tenant',$2,'renewal_expired','renewal_voting','ended')`,
        [tenant.branch_id,tenantId,req.auth!.userId]);
      return {status:'ended',reason:'deadline_expired'};
    }
    const member=await tx.query<{id:string;position:number}>(
      `SELECT id,position FROM tenant_members
       WHERE tenant_id=$1 AND user_id=$2 AND registration_status='registered'
       FOR UPDATE`,[tenantId,req.auth!.userId]);
    if(!member.rowCount) throw new AppError({code:'RENEWAL_MEMBER_REQUIRED',httpStatus:403,message:'Only a current registered saver can vote'});
    await tx.query(
      `INSERT INTO tenant_renewal_votes(tenant_id,tenant_member_id,user_id,vote)
       VALUES($1,$2,$3,$4)
       ON CONFLICT(tenant_id,user_id) DO UPDATE SET vote=EXCLUDED.vote,voted_at=NOW()`,
      [tenantId,member.rows[0].id,req.auth!.userId,input.vote]);
    await tx.query(
      `INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,new_state,metadata)
       VALUES($1,$2,$3,'tenant_renewal_vote',$2,'renewal_vote_cast',$4,$5::jsonb)`,
      [tenant.branch_id,tenantId,req.auth!.userId,input.vote,JSON.stringify({position:member.rows[0].position})]);
    if(input.vote==='end'){
      await tx.query("UPDATE tenants SET status='ended' WHERE id=$1",[tenantId]);
      await tx.query(
        `INSERT INTO notifications(user_id,tenant_id,channel,notification_type,payload,status,sent_at)
         SELECT user_id,$1,'in_app','tenant.renewal_ended',$2::jsonb,'sent',NOW()
         FROM tenant_members WHERE tenant_id=$1 AND registration_status='registered'`,
        [tenantId,JSON.stringify({reason:'member_voted_end'})]);
      await tx.query(
        `INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state)
         VALUES($1,$2,$3,'tenant',$2,'renewal_declined','renewal_voting','ended')`,
        [tenant.branch_id,tenantId,req.auth!.userId]);
      return {status:'ended',reason:'member_voted_end'};
    }
    const votes=await tx.query<{eligible:number;continues:number;ends:number}>(
      `SELECT
        (SELECT COUNT(*)::int FROM tenant_members WHERE tenant_id=$1 AND registration_status='registered') AS eligible,
        COUNT(*) FILTER(WHERE vote='continue')::int AS continues,
        COUNT(*) FILTER(WHERE vote='end')::int AS ends
       FROM tenant_renewal_votes WHERE tenant_id=$1`,[tenantId]);
    const v=votes.rows[0];
    if(v.continues!==v.eligible) return {status:'renewal_voting',votesCast:v.continues,eligibleMembers:v.eligible};

    const config=await tx.query<{frequency:'weekly'|'monthly';duration_periods:number;max_co_savers:number}>(
      'SELECT frequency,duration_periods,max_co_savers FROM circle_configurations WHERE id=$1',[tenant.configuration_id]);
    const cfg=config.rows[0];
    const seq=await tx.query<{next_sequence:number}>(
      'SELECT COALESCE(MAX(tenant_sequence),0)+1 AS next_sequence FROM tenants WHERE configuration_id=$1',[tenant.configuration_id]);
    const next=await tx.query<{id:string}>(
      `INSERT INTO tenants(branch_id,configuration_id,tenant_sequence,capacity,renewed_from_tenant_id)
       VALUES($1,$2,$3,$4,$5) RETURNING id`,
      [tenant.branch_id,tenant.configuration_id,seq.rows[0].next_sequence,cfg.max_co_savers,tenantId]);
    const nextId=next.rows[0].id;
    await tx.query(
      `INSERT INTO tenant_members(tenant_id,user_id,position,registration_status,onboarding_status,verification_status,joined_at,verified_at)
       SELECT $1,user_id,position,'registered',onboarding_status,verification_status,NOW(),verified_at
       FROM tenant_members WHERE tenant_id=$2 AND registration_status='registered'
       ORDER BY position`,[nextId,tenantId]);
    await tx.query("UPDATE tenants SET status='active',activated_at=NOW(),schedule_start_at=NOW(),schedule_end_at=NOW()+CASE WHEN $2='weekly' THEN make_interval(weeks=>$3) ELSE make_interval(months=>$3) END WHERE id=$1",
      [nextId,cfg.frequency,cfg.duration_periods]);
    await tx.query(
      `INSERT INTO contribution_periods(tenant_id,period_number,period_start_at,due_at,period_end_at)
       SELECT $1,n,
         start_at+CASE WHEN $2='weekly' THEN make_interval(weeks=>n-1) ELSE make_interval(months=>n-1) END,
         start_at+CASE WHEN $2='weekly' THEN make_interval(weeks=>n) ELSE make_interval(months=>n) END,
         start_at+CASE WHEN $2='weekly' THEN make_interval(weeks=>n) ELSE make_interval(months=>n) END
       FROM generate_series(1,$3::integer) AS p(n)
       CROSS JOIN (SELECT activated_at AS start_at FROM tenants WHERE id=$1) s`,
      [nextId,cfg.frequency,cfg.duration_periods]);
    await tx.query("UPDATE contribution_periods SET status='open' WHERE tenant_id=$1 AND period_number=1",[nextId]);
    await tx.query("UPDATE tenants SET renewed_to_tenant_id=$2,status='completed' WHERE id=$1",[tenantId,nextId]);
    await tx.query(
      `INSERT INTO notifications(user_id,tenant_id,channel,notification_type,payload,status,sent_at)
       SELECT user_id,$1,'in_app','tenant.renewed',$2::jsonb,'sent',NOW()
       FROM tenant_members WHERE tenant_id=$1 AND registration_status='registered'`,
      [nextId,JSON.stringify({previousTenantId:tenantId,nextTenantId:nextId})]);
    await tx.query(
      `INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,previous_state,new_state,metadata)
       VALUES($1,$2,$3,'tenant',$2,'tenant_renewed','renewal_voting','completed',$4::jsonb)`,
      [tenant.branch_id,tenantId,req.auth!.userId,JSON.stringify({nextTenantId:nextId,configurationId:tenant.configuration_id})]);
    await tx.query(
      `INSERT INTO lifecycle_events(branch_id,tenant_id,actor_user_id,entity_type,entity_id,event_type,new_state,metadata)
       VALUES($1,$2,$3,'tenant',$2,'renewal_cycle_created','active',$4::jsonb)`,
      [tenant.branch_id,nextId,req.auth!.userId,JSON.stringify({renewedFromTenantId:tenantId})]);
    return {status:'renewed',tenantId:nextId,previousTenantId:tenantId};
  });
  res.json({ok:true,data:outcome});
}));

export {router as renewalsRoutes};
