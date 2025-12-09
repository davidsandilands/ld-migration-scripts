/**
 * PostHog-specific type definitions
 * 
 * These types represent the structure of PostHog API responses.
 * Based on PostHog API documentation: https://posthog.com/docs/api/feature-flags
 */

export interface PostHogFlag {
  id: number;
  key: string;
  name: string;
  description?: string;
  active?: boolean;
  created_at?: string;
  created_by?: {
    id: number;
    uuid: string;
    distinct_id: string;
    email: string;
    first_name?: string;
    last_name?: string;
  };
  updated_at?: string;
  tags?: string[];
  filters?: PostHogFilters;
  rollout_percentage?: number;
  ensure_experience_continuity?: boolean;
  deleted?: boolean;
  // For multivariate flags
  variants?: PostHogVariant[];
}

export interface PostHogFilters {
  groups?: PostHogFilterGroup[];
  multivariate?: PostHogMultivariate;
  payloads?: Record<string, any>;
}

export interface PostHogFilterGroup {
  properties?: PostHogPropertyFilter[];
  rollout_percentage?: number;
  variant?: string;
}

export interface PostHogPropertyFilter {
  key: string;
  value?: any;
  operator?: string;
  type?: string;
}

export interface PostHogMultivariate {
  variants?: PostHogVariant[];
}

export interface PostHogVariant {
  key: string;
  name?: string;
  rollout_percentage?: number;
  value?: any;
}

/**
 * PostHog API response wrapper (if paginated)
 */
export interface PostHogApiResponse<T> {
  results?: T[];
  count?: number;
  next?: string | null;
  previous?: string | null;
}

