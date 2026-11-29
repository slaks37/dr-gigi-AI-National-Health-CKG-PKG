import 'server-only';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FIREBASE_CONFIG } from '../config/firebase';
import { researchPreviewEnabled } from '../server/research-preview';
import { previewCredential } from '../server/preview-credential';

if (!getApps().length) {
  initializeApp({
    projectId: process.env.GCLOUD_PROJECT || FIREBASE_CONFIG.projectId,
    ...(researchPreviewEnabled() ? { credential: previewCredential() } : {}),
  });
}

export const adminAuth = getAuth();
