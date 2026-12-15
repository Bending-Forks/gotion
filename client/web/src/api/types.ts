// The types of src/api/generated/ come from the OpenAPI specifications of the services through `npm run generate`, and are never edited by hand
import type { components as account } from './generated/account'
import type { components as editing } from './generated/editing'
import type { components as gateway } from './generated/gateway'
import type { components as membership } from './generated/membership'

export type Credentials = account['schemas']['Credentials']

export type Workspace = account['schemas']['Workspace']

export type Role = membership['schemas']['Role']

export type Member = membership['schemas']['Member']

export type Invitation = membership['schemas']['Invitation']

export type DirectoryEntry = gateway['schemas']['DirectoryEntry']

export type Directory = gateway['schemas']['Directory']

export type PageMetadata = editing['schemas']['PageMetadata']

export type PageTree = editing['schemas']['PageTree']

export type PageTreeEntry = editing['schemas']['PageTreeEntry']

// RFC 9457, the error body of every service
export type Problem = account['schemas']['Problem']

export type Profile = account['schemas']['Profile']

export type Registration = account['schemas']['Registration']
