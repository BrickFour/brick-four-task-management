import { Project } from '../types';
import { persistProject, persistDeleteProject } from './mongodb';

/**
 * In-memory cache of Projects, written through to MongoDB on every set/delete (same pattern
 * as tasksStore). Hydrated from Mongo at cold start and on every periodic resync.
 */
class ProjectsStore {
  public projects: Map<string, Project> = new Map();

  save(project: Project) {
    this.projects.set(project.id, project);
    persistProject(project).catch((e) => console.error('Failed to persist project:', e));
  }

  remove(projectId: string) {
    this.projects.delete(projectId);
    persistDeleteProject(projectId).catch((e) => console.error('Failed to delete project:', e));
  }

  get(projectId: string | null | undefined): Project | undefined {
    if (!projectId) return undefined;
    return this.projects.get(projectId);
  }

  all(): Project[] {
    return Array.from(this.projects.values());
  }
}

export const projectsStore = new ProjectsStore();
