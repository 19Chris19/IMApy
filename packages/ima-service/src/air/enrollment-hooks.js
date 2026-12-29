'use strict';

function createAirEnrollmentHooks(manager) {
  const runs = new Map();
  return {
    async onEnrolled(accountId) {
      const enrollment = { cancelled: false, id: null };
      runs.set(accountId, enrollment);
      try {
        const run = await manager.startForAccount(accountId, { mode: 'basic', confirm: true,
          authorizedRequestCount: 1, activateEnrollment: true,
          onStarted: started => {
            enrollment.id = started.id;
            if (enrollment.cancelled) manager.cancel(started.id);
          } });
        const report = await manager.waitFor(run.runId);
        const code = report?.failureStage === 'qualification_commit' && report.results?.some(result => result.passed)
          ? 'answered_not_saved' : report?.failureCategory || 'ok';
        return { success: report?.status === 'succeeded', commitApplied: report?.commitApplied === true,
          warning: report?.warnings?.[0] || '', code,
          outcomeUnknown: report?.usedRequests > 0 && !report.results?.some(result => result.terminals > 0) };
      } finally { runs.delete(accountId); }
    },
    onCancelVerification(accountId) {
      const enrollment = runs.get(accountId);
      if (!enrollment) return null;
      enrollment.cancelled = true;
      if (!enrollment.id) return null;
      try { manager.cancel(enrollment.id); }
      catch (error) { if (error.code !== 'qualification_run_not_found') throw error; }
      const report = manager.getReport(enrollment.id);
      return { completed: report.commitApplied === true, commitApplied: report.commitApplied === true,
        warning: report.warnings?.[0] || '' };
    },
  };
}

module.exports = { createAirEnrollmentHooks };
