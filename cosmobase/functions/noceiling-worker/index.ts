import { createClient } from 'npm:@supabase/supabase-js@2'

const headers = { 'Content-Type': 'application/json' }

async function runModels(prompt: string) {
  const base = Deno.env.get('MODELS_API_BASE_URL') || Deno.env.get('MODELS_BASE_URL')
  const key = Deno.env.get('MODELS_API_KEY')
  if (!base || !key) throw new Error('Models gateway credentials are not configured')

  const response = await fetch(`${base.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: Deno.env.get('MODELS_MODEL') || 'default',
      temperature: 0.2,
      messages: [
        { role: 'system', content: 'You are the NoCeiling execution planner. Return a concise structured plan. Never perform external side effects or request credentials.' },
        { role: 'user', content: prompt },
      ],
    }),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data?.error?.message || 'Models gateway request failed')
  return data
}

Deno.serve(async (req) => {
  const expected = Deno.env.get('NOCEILING_CRON_SECRET')
  const provided = req.headers.get('x-noceiling-cron')
  if (!expected || !provided || provided !== expected) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers })
  }

  const url = Deno.env.get('SUPABASE_URL')!
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const supabase = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const worker = `supabase-worker-${Deno.env.get('DENO_REGION') || 'edge'}`
  const { data: jobs, error: claimError } = await supabase.rpc('noceiling_claim_jobs', { worker, batch_size: 5 })
  if (claimError) return new Response(JSON.stringify({ error: claimError.message }), { status: 503, headers })

  const results = []
  for (const job of jobs || []) {
    try {
      const result = await runModels(job.payload?.prompt || `Execute the approved ${job.kind} mission for automation ${job.automation_id || 'unknown'}.`)
      if (job.kind === 'plan' && job.automation_id) {
        const update = await supabase.from('noceiling_automations').update({ status: 'Needs review', status_tone: 'review', definition: { prompt: job.payload?.prompt, plan: result, provider: 'Models' } }).eq('id', job.automation_id)
        if (update.error) throw update.error
      }
      if (job.kind === 'run_automation' && job.payload?.run_id) {
        const update = await supabase.from('noceiling_runs').update({ state: 'Completed', action: 'Models execution plan completed', output: result, error: null, completed_at: new Date().toISOString() }).eq('id', job.payload.run_id)
        if (update.error) throw update.error
        if (job.payload?.campaign_id) {
          const campaignUpdate = await supabase.from('noceiling_campaigns').update({ status: 'Completed' }).eq('id', job.payload.campaign_id)
          if (campaignUpdate.error) throw campaignUpdate.error
        }
        const increment = await supabase.rpc('noceiling_increment_run_count', { target_automation: job.automation_id })
        if (increment.error) throw increment.error
      }
      const finished = await supabase.rpc('noceiling_finish_job', { job_id: job.id, succeeded: true, failure: null })
      if (finished.error) throw finished.error
      results.push({ id: job.id, state: 'succeeded' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // The queue retries with backoff until max_attempts, so a transient
      // Models error is only a failure once the last attempt has failed.
      const finalAttempt = Number(job.attempts || 0) >= Number(job.max_attempts || 5)
      if (job.kind === 'run_automation') {
        if (finalAttempt) {
          if (job.payload?.run_id) await supabase.from('noceiling_runs').update({ state: 'Failed', error: message, completed_at: new Date().toISOString() }).eq('id', job.payload.run_id)
          if (job.payload?.campaign_id) await supabase.from('noceiling_campaigns').update({ status: 'Failed' }).eq('id', job.payload.campaign_id)
        } else if (job.payload?.run_id) {
          await supabase.from('noceiling_runs').update({ state: 'Queued', error: message, action: `Retrying after a temporary Models error (attempt ${job.attempts} of ${job.max_attempts || 5})` }).eq('id', job.payload.run_id)
        }
      }
      await supabase.rpc('noceiling_finish_job', { job_id: job.id, succeeded: false, failure: message })
      results.push({ id: job.id, state: 'failed', error: message })
    }
  }

  return new Response(JSON.stringify({ ok: true, provider: 'Models', claimed: jobs?.length || 0, results }), { status: 200, headers })
})
