import AppError from '../../errors/AppError.js';
import IWorkerProfileRepository from '../interfaces/WorkerRepository.js';
import { handlePrismaError, Repository } from './Repository.js';
import { IDType } from '../interfaces/Repository.js';
import {
  SpecializationsTree,
  SpecializationsWithSubSpecializations,
} from '../../domain/specialization.entity.js';
import { isEmptyFilter } from './utils.js';
import {
  WorkerOrdersStatistics,
  WorkerProfile,
  WorkerProfileCreateInput,
  WorkerProfileFilter,
  WorkerProfileUpdateInput,
  WorkerProfileVerification,
  WorkerProfileVerificationCreateInput,
} from '../../domain/workerProfile.entity.js';
import {
  Day,
  DayWorkingHours,
  DayWorkingHoursCreateInput,
  DayWorkingHoursReturn,
} from '../../domain/workingHours.entity.js';
import { handlePagination, handleSort } from '../../utils/handleFilteration.js';
import { PaginationOptions, PaginatedResultMeta, SortOptions } from '../../types/query.js';
import { Prisma, PrismaClient } from 'src/generated/prisma/client.js';
import { ExploreWorkerPublicDetail } from '../../types/exploreWorker.js';
import { Government, GovernmentFilter } from 'src/domain/government.entity.js';
import { convertDayNumberToEnum } from 'src/utils/dayNumberToEnum.js';

type SpecializationsWithSubSpecializationsPrisma = Prisma.SpecializationGetPayload<{
  include: { subSpecializations: true };
}>;
type DayWorkingHoursPrisma = Prisma.DayWorkingHoursGetPayload<{}>;

export default class WorkerProfileRepository
  extends Repository
  implements IWorkerProfileRepository
{
  constructor(
    prisma: PrismaClient | import('src/generated/prisma/client.js').Prisma.TransactionClient
  ) {
    super(prisma);
  }

  private toDomain(record: WorkerProfile): WorkerProfile {
    return {
      id: record.id,
      userId: record.userId,
      experienceYears: record.experienceYears,
      isInTeam: record.isInTeam,
      acceptsUrgentJobs: record.acceptsUrgentJobs,
      bio: record.bio ?? undefined,
      rate: record.rate ?? 0,
      ratingCount: record.ratingCount,
      completedJobsCount: record.completedJobsCount,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  private toDomainVerification(record: WorkerProfileVerification): WorkerProfileVerification {
    return {
      id: record.id,
      workerProfileId: record.workerProfileId,
      idWithPersonalImageUrl: record.idWithPersonalImageUrl,
      idDocumentUrl: record.idDocumentUrl,
      reason: record.reason,
      status: record.status,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  private toDomainDayWorkingHours(record: DayWorkingHoursPrisma): DayWorkingHours {
    return {
      day: record.day,
      startTime: record.startTime,
      endTime: record.endTime,
    };
  }

  private toDomainSpecializationsWithSubSpecializations(
    records: SpecializationsWithSubSpecializationsPrisma[]
  ): SpecializationsWithSubSpecializations {
    return records.map((record) => ({
      id: record.id,

      name: record.name,
      nameAr: record.nameAr,
      category: record.category,
      ordersCount: record.ordersCount,
      subSpecializations: record.subSpecializations,

      updatedAt: record.updatedAt,
      createdAt: record.createdAt,
    }));
  }

  async exists({ workerFilter }: { workerFilter: WorkerProfileFilter }): Promise<boolean> {
    try {
      if (isEmptyFilter(workerFilter)) return false;
      const count = await this.prismaClient.workerProfile.count({
        where: workerFilter,
      });
      return count > 0;
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'exists');
    }
  }

  async find({
    workerFilter,
  }: {
    workerFilter: WorkerProfileFilter;
  }): Promise<WorkerProfile | null> {
    try {
      const record = await this.prismaClient.workerProfile.findFirst({
        where: workerFilter,
      });
      return record ? this.toDomain(record) : null;
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'find');
    }
  }

  async findOrdersStatistics(params: { workerProfileId: IDType }): Promise<WorkerOrdersStatistics> {
    const { workerProfileId } = params;
    const [stats] = await this.prismaClient.$queryRaw<
      Array<WorkerOrdersStatistics>
    >(Prisma.sql`SELECT
  (COUNT(*) FILTER (WHERE "orderStatus" = 'PENDING'))::int AS pending,
  (COUNT(*) FILTER (WHERE "orderStatus" = 'CANCELLED'))::int AS canceled,
  (COUNT(*) FILTER (WHERE "orderStatus" = 'COMPLETED'))::int AS completed,
  (COUNT(*) FILTER (
    WHERE "workStartedAt" IS NOT NULL
      AND "workFinishedAt" IS NULL
      AND ("workStartedAt"::date = CURRENT_DATE OR CURRENT_DATE BETWEEN "workStartedAt"::date AND COALESCE("workFinishedAt"::date, CURRENT_DATE))
  ))::int AS today
FROM orders
WHERE "workerProfileId" = ${workerProfileId};`);

    return stats;
  }

  /**
   * Public explore profile: approved worker, active user, with user / portfolio / project images.
   * Missing relations are returned as null; arrays are never undefined.
   */
  async findExploreWorkerById(userId: string): Promise<ExploreWorkerPublicDetail | null> {
    try {
      const record = await this.prismaClient.user.findUnique({
        where: {
          id: userId,
        },
        include: {
          workerProfile: {
            include: {
              _count: {
                select: {
                  Order: { where: { rate: { not: -1 } } },
                },
              },
              portfolio: {
                include: {
                  projectImages: true,
                },
              },
            },
          },
          locations: {
            where: {
              isMain: true,
            },
            include: {
              government: true,
              city: true,
            },
          },
        },
      });

      if (!record || !record.workerProfile) return null;

      return this.mapExploreWorkerPublicDetail(record, record.workerProfile._count.Order);
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'findExploreWorkerById');
    }
  }

  private mapExploreWorkerPublicDetail(
    row: Prisma.UserGetPayload<{
      include: {
        workerProfile: {
          include: {
            portfolio: {
              include: {
                take: 1;
                projectImages: true;
              };
            };
          };
        };
        locations: {
          where: {
            isMain: true;
          };
          include: {
            government: true;
            city: true;
          };
        };
      };
    }>,
    ratedOrdersCount: number
  ): ExploreWorkerPublicDetail {
    const mainLocation = row.locations?.[0];

    return {
      userInfo: {
        id: row.id,
        isOnline: row.isOnline,
        profileImageUrl: row.profileImageUrl,
        name: `${row.firstName} ${row.middleName} ${row.lastName}`,
      },

      location: mainLocation && {
        id: mainLocation.id,
        address: mainLocation.address,
        addressNotes: mainLocation.addressNotes,
        city: {
          id: mainLocation.cityId,
          name: mainLocation.city?.name,
          nameAr: mainLocation.city?.nameAr,
          long: mainLocation.city?.long,
          lat: mainLocation.city?.lat,
        },
        government: {
          id: mainLocation.governmentId,
          name: mainLocation.government?.name,
          nameAr: mainLocation.government?.nameAr,
          long: mainLocation.government?.long,
          lat: mainLocation.government?.lat,
        },
      },
      workInfo: {
        bio: row.workerProfile?.bio,
        experienceYears: row.workerProfile?.experienceYears,
        rate: row.workerProfile?.rate,
        isInTeam: row.workerProfile?.isInTeam,
        acceptsUrgentJobs: row.workerProfile?.acceptsUrgentJobs,
        completedJobsCount: row.workerProfile?.completedJobsCount,
        ratingCount: ratedOrdersCount,
      },
      portfolio: {
        id: row.workerProfile?.portfolio?.id ?? '',
        mainImage: row.workerProfile?.portfolio?.projectImages?.[0]?.imageUrl ?? '',
      },
    };
  }

  async findOnline({
    workerFilter,
    pagination,
    sort,
  }: {
    workerFilter: WorkerProfileFilter;
    pagination?: PaginationOptions;
    sort?: SortOptions<WorkerProfile>;
  }): Promise<PaginatedResultMeta & { workerProfiles: WorkerProfile[] }> {
    try {
      const whereCondition = {
        user: { isOnline: true },
        ...workerFilter,
      };

      const total = await this.prismaClient.workerProfile.count({
        where: whereCondition,
      });
      const sortQuery = handleSort(sort);
      const { paginationResult, paginationQuery } = handlePagination({
        total,
        paginationOptions: pagination,
      });

      const profiles = await this.prismaClient.workerProfile.findMany({
        where: whereCondition,
        ...paginationQuery,
        orderBy: sortQuery,
      });

      return {
        workerProfiles: profiles.map((p) => this.toDomain(p)),
        ...paginationResult,
        count: profiles.length,
        hasNext: paginationResult.page < paginationResult.totalPages,
        hasPrev: paginationResult.page > 1,
      };
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'findOnline');
    }
  }

  async findWorkGovernments({
    workerProfileFilter,
    governmentFilter,
    pagination,
  }: {
    workerProfileFilter: WorkerProfileFilter;
    governmentFilter?: GovernmentFilter;
    pagination?: PaginationOptions;
  }): Promise<PaginatedResultMeta & { governments: Government[] }> {
    try {
      const page = pagination?.page || 1;
      const limit = pagination?.limit || 10;
      const offset = (page - 1) * limit;

      const profile = await this.prismaClient.workerProfile.findFirst({
        where: workerProfileFilter,
        select: { id: true },
      });
      const ultimateFilter = !isEmptyFilter(governmentFilter)
        ? { AND: [{ workers: { some: { id: profile.id } } }, governmentFilter] }
        : { workers: { some: { id: profile.id } } };

      if (!profile) {
        return {
          governments: [],
          page,
          limit,
          count: 0,
          total: 0,
          totalPages: 0,
          hasNext: false,
          hasPrev: false,
        };
      }

      console.log(ultimateFilter);
      const total = await this.prismaClient.government.count({
        where: ultimateFilter,
      });

      const governments = await this.prismaClient.government.findMany({
        where: ultimateFilter,
        skip: offset,
        take: limit,
      });

      const totalPages = Math.ceil(total / limit);

      return {
        governments: governments,
        page,
        limit,
        count: governments.length,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      };
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'findWorkGovernments');
    }
  }

  async findVerification({
    workerFilter,
  }: {
    workerFilter: WorkerProfileFilter;
  }): Promise<WorkerProfileVerification | null> {
    try {
      const workerProfile = await this.prismaClient.workerProfile.findFirst({
        where: workerFilter,
      });

      if (!workerProfile) return null;

      const verification = await this.prismaClient.workerVerification.findFirst({
        where: { workerProfileId: workerProfile.id },
      });

      return verification ? this.toDomainVerification(verification) : null;
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'findVerification');
    }
  }

  async findDaysWorkingHoursByUserId({ userId }: { userId: IDType }): Promise<DayWorkingHours[]> {
    try {
      const workerProfile = await this.prismaClient.workerProfile.findFirst({
        where: { userId },
        include: { daysWorkingHours: true },
      });

      return workerProfile.daysWorkingHours.map((dayWorkingHours) =>
        this.toDomainDayWorkingHours(dayWorkingHours)
      );
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'findWorkingHoursByUserId');
    }
  }

  async findSpecializationsWithSubSpecializations({
    filter,
  }: {
    filter: WorkerProfileFilter;
  }): Promise<SpecializationsWithSubSpecializations> {
    try {
      const workerProfile = await this.prismaClient.workerProfile.findFirst({
        where: filter,
        include: {
          chosenSpecializations: {
            include: {
              subSpecialization: true,
              specialization: true,
            },
          },
        },
      });

      if (!workerProfile) {
        return this.toDomainSpecializationsWithSubSpecializations([]);
      }

      const treeMap = new Map<string, SpecializationsWithSubSpecializationsPrisma>();
      for (let specialization of workerProfile.chosenSpecializations) {
        if (!treeMap.has(specialization.specializationId)) {
          treeMap.set(specialization.specializationId, {
            id: specialization.specializationId,
            name: specialization.specialization.name,
            nameAr: specialization.specialization.nameAr,
            category: specialization.specialization.category,
            ordersCount: specialization.specialization.ordersCount,
            subSpecializations: [],
            updatedAt: specialization.specialization.updatedAt,
            createdAt: specialization.specialization.createdAt,
          });
        }
        treeMap
          .get(specialization.specializationId)!
          .subSpecializations.push(specialization.subSpecialization);
      }

      return this.toDomainSpecializationsWithSubSpecializations(Array.from(treeMap.values()));
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'findSpecializations');
    }
  }

  async findSpecializations({
    mainSpecializationIds,
    filter,
    pagination,
  }: {
    mainSpecializationIds: IDType[];
    filter: WorkerProfileFilter;
    pagination?: PaginationOptions;
  }): Promise<PaginatedResultMeta & { specializationIds: IDType[] }> {
    try {
      const page = pagination?.page || 1;
      const limit = pagination?.limit || 10;
      const offset = (page - 1) * limit;

      const profile = await this.prismaClient.workerProfile.findFirst({
        where: filter,
        select: { id: true },
      });

      if (!profile) {
        return {
          specializationIds: [],
          page,
          limit,
          count: 0,
          total: 0,
          totalPages: 0,
          hasNext: false,
          hasPrev: false,
        };
      }

      const whereClause: Prisma.ChosenSpecializationWhereInput = {
        workerProfileId: profile.id,
      };
      if (mainSpecializationIds.length > 0) {
        whereClause.specializationId = { in: mainSpecializationIds as string[] };
      }

      const totalGroup = await this.prismaClient.chosenSpecialization.groupBy({
        by: ['specializationId'],
        where: whereClause,
      });
      const total = totalGroup.length;

      const specs = await this.prismaClient.chosenSpecialization.findMany({
        where: whereClause,
        distinct: ['specializationId'],
        skip: offset,
        take: limit,
      });

      const totalPages = Math.ceil(total / limit);

      return {
        specializationIds: specs.map((s) => s.specializationId),
        page,
        limit,
        count: specs.length,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      };
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'findSpecializations');
    }
  }

  async create({
    userId,
    workerProfile,
  }: {
    userId: IDType;
    workerProfile: WorkerProfileCreateInput;
  }): Promise<WorkerProfile> {
    try {
      const record = await this.prismaClient.workerProfile.create({
        data: {
          user: { connect: { id: userId } },
          ...workerProfile,
        },
      });
      return this.toDomain(record);
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'create');
    }
  }

  async insertWorkGovernments({
    workerFilter,
    governmentIds,
  }: {
    workerFilter: WorkerProfileFilter;
    governmentIds: IDType[];
  }): Promise<void> {
    try {
      if (isEmptyFilter(workerFilter)) return;

      await this.prismaClient.workerProfile.update({
        where: workerFilter as Prisma.WorkerProfileWhereUniqueInput,
        data: {
          workGovernments: {
            connect: governmentIds.map((gid) => ({ id: gid })),
          },
        },
      });
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'insertWorkGovernments');
    }
  }

  async insertSpecializations({
    workerFilter,
    specializations,
  }: {
    workerFilter: WorkerProfileFilter;
    specializations: IDType[];
  }): Promise<void> {
    try {
      if (isEmptyFilter(workerFilter)) return;

      const existingProfile = await this.prismaClient.workerProfile.findFirst({
        where: workerFilter,
      });

      if (!existingProfile) return;

      const data = specializations.map((specializationId) => ({
        workerProfileId: existingProfile.id,
        specializationId,
        subSpecializationId: specializationId,
      }));

      await this.prismaClient.chosenSpecialization.createMany({
        data,
        skipDuplicates: true,
      });
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'insertSpecializations');
    }
  }

  async insertSubSpecializations({
    workerFilter,
    specializationsTree,
  }: {
    workerFilter: WorkerProfileFilter;
    specializationsTree: SpecializationsTree;
  }): Promise<void> {
    try {
      if (isEmptyFilter(workerFilter)) return;

      const existingProfile = await this.prismaClient.workerProfile.findFirst({
        where: workerFilter,
      });

      if (!existingProfile) return;

      const data = specializationsTree.reduce((acc, current) => {
        return [
          ...acc,
          ...current.subIds.map((subSpecializationId) => ({
            workerProfileId: existingProfile.id,
            specializationId: current.mainId,
            subSpecializationId,
          })),
        ];
      }, []);

      await this.prismaClient.chosenSpecialization.createMany({
        data,
        skipDuplicates: true,
      });
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'insertSubSpecializations');
    }
  }

  async setVerification({
    workerProfileId,
    verification,
  }: {
    workerProfileId: IDType;
    verification: WorkerProfileVerificationCreateInput;
  }): Promise<WorkerProfileVerification> {
    try {
      const existing = await this.prismaClient.workerVerification.findFirst({
        where: { workerProfileId: workerProfileId as string },
      });

      if (existing) {
        const updated = await this.prismaClient.workerVerification.update({
          where: { id: existing.id },
          data: {
            idWithPersonalImageUrl: verification.idWithPersonalImageUrl as string,
            idDocumentUrl: verification.idDocumentUrl as string,
            reason: verification.reason as string | undefined,
            status: verification.status || 'PENDING',
          },
        });

        return this.toDomainVerification(updated);
      }

      const created = await this.prismaClient.workerVerification.create({
        data: {
          workerProfileId: workerProfileId as string,
          idWithPersonalImageUrl: verification.idWithPersonalImageUrl as string,
          idDocumentUrl: verification.idDocumentUrl as string,
          reason: verification.reason as string | undefined,
          status: verification.status || 'PENDING',
        },
      });

      return this.toDomainVerification(created);
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'setVerification');
    }
  }

  async update({
    workerFilter,
    workerProfile,
  }: {
    workerFilter: WorkerProfileFilter;
    workerProfile: WorkerProfileUpdateInput;
  }): Promise<WorkerProfile> {
    try {
      if (isEmptyFilter(workerFilter)) {
        throw new Error('Worker profile not found');
      }

      const existingProfile = await this.prismaClient.workerProfile.findFirst({
        where: workerFilter,
      });

      if (!existingProfile) {
        throw new Error('Worker profile not found');
      }

      const updated = await this.prismaClient.workerProfile.update({
        where: { id: existingProfile.id },
        data: workerProfile,
      });
      return this.toDomain(updated);
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'update');
    }
  }

  async delete({ workerFilter }: { workerFilter: WorkerProfileFilter }): Promise<void> {
    try {
      if (isEmptyFilter(workerFilter)) return;

      const existingProfile = await this.prismaClient.workerProfile.findFirst({
        where: workerFilter,
      });

      if (!existingProfile) return;

      await this.prismaClient.workerProfile.delete({
        where: { id: existingProfile.id },
      });
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'delete');
    }
  }

  async deleteWorkGovernments({
    workerFilter,
    governmentIds,
  }: {
    workerFilter: WorkerProfileFilter;
    governmentIds: IDType[];
  }): Promise<void> {
    try {
      if (isEmptyFilter(workerFilter)) return;

      await this.prismaClient.workerProfile.update({
        where: workerFilter as Prisma.WorkerProfileWhereUniqueInput,
        data: {
          workGovernments: {
            disconnect: governmentIds.map((gid) => ({ id: gid })),
          },
        },
      });
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'deleteWorkGovernments');
    }
  }

  async deleteSpecializations({
    workerFilter,
    specializations,
  }: {
    workerFilter: WorkerProfileFilter;
    specializations: IDType[];
  }): Promise<void> {
    try {
      if (isEmptyFilter(workerFilter)) return;

      await this.prismaClient.chosenSpecialization.deleteMany({
        where: {
          workerProfile: workerFilter as Prisma.WorkerProfileWhereInput,
          specializationId: { in: specializations },
        },
      });
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'deleteSpecializations');
    }
  }

  async deleteSubSpecializations({
    workerFilter,
    specializationsTree,
  }: {
    workerFilter: WorkerProfileFilter;
    specializationsTree: SpecializationsTree;
  }): Promise<void> {
    try {
      if (isEmptyFilter(workerFilter)) return;

      const existingProfile = await this.prismaClient.workerProfile.findFirst({
        where: workerFilter,
      });

      if (!existingProfile) return;

      await this.prismaClient.chosenSpecialization.deleteMany({
        where: {
          workerProfileId: existingProfile.id,
          OR: specializationsTree.map((treeNode) => ({
            specializationId: treeNode.mainId,
            subSpecializationId: { in: treeNode.subIds },
          })),
        },
      });
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'deleteSubSpecializations');
    }
  }

  async deleteAllWorkGovernments({
    workerFilter,
  }: {
    workerFilter: WorkerProfileFilter;
  }): Promise<void> {
    try {
      if (isEmptyFilter(workerFilter)) return;

      await this.prismaClient.workerProfile.update({
        where: workerFilter as Prisma.WorkerProfileWhereUniqueInput,
        data: {
          workGovernments: {
            set: [],
          },
        },
      });
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'deleteAllWorkGovernments');
    }
  }

  async deleteAllSpecializations({
    workerFilter,
  }: {
    workerFilter: WorkerProfileFilter;
  }): Promise<void> {
    try {
      if (isEmptyFilter(workerFilter)) return;

      await this.prismaClient.chosenSpecialization.deleteMany({
        where: {
          workerProfile: workerFilter as Prisma.WorkerProfileWhereInput,
        },
      });
    } catch (error: unknown) {
      throw handlePrismaError(error as Error, 'deleteAllSpecializations');
    }
  }

  // ============================================
  // Search Operations
  // ============================================

  /**
   * Search for approved workers with pagination, filtering, and sorting
   */

  async searchWorkers({
    specializationId,
    subSpecializationId,
    governmentId,
    availability,
    acceptsUrgentJobs,
    highestRated,
    nearest,
    location,
    page = 1,
    limit = 10,
    excludeUserId,
  }: {
    specializationId?: string;
    subSpecializationId?: string;
    governmentId?: string;
    availability?: boolean;
    acceptsUrgentJobs?: boolean;
    highestRated?: boolean;
    nearest?: boolean;
    location?: { latitude: number; longitude: number };
    page: number;
    limit: number;
    excludeUserId?: string;
  }): Promise<{
    workers: {
      workerId: string;
      name: string;
      profileImage: string | null;
      rating: number;
      ratingCount: number;
      completedServices: number;
      distance?: number;
      isAvailableNow: boolean;
    }[];
    meta: {
      page: number;
      limit: number;
      count: number;
      hasNext: boolean;
      hasPrev: boolean;
    };
  }> {
    const parsedLimit =
      typeof limit === 'string' ? Math.min(parseInt(limit, 10), 20) : Math.min(limit, 20);

    const parsedPage = typeof page === 'string' ? parseInt(page, 10) : page;
    const normalizedLimit = Math.min(Math.max(parsedLimit || 10, 1), 50);
    const normalizedPage = Math.max(parsedPage || 1, 1);
    const offset = (normalizedPage - 1) * normalizedLimit;
    const fetchLimit = normalizedLimit + 1;

    const customerLat = location?.latitude;
    const customerLong = location?.longitude;
    const hasCoords = Number.isFinite(customerLat) && Number.isFinite(customerLong);

    const specFilter = subSpecializationId
      ? Prisma.sql`
        AND EXISTS (
          SELECT 1 FROM "chosen_specializations" cs
          WHERE cs."workerProfileId"     = wp."id"
            AND cs."subSpecializationId" = ${subSpecializationId}
        )`
      : specializationId
        ? Prisma.sql`
          AND EXISTS (
            SELECT 1 FROM "chosen_specializations" cs
            LEFT JOIN "sub_specializations" ss ON ss."id" = cs."subSpecializationId"
            WHERE cs."workerProfileId" = wp."id"
              AND (
                cs."specializationId"      = ${specializationId}
                OR ss."mainSpecializationId" = ${specializationId}
              )
          )`
        : Prisma.sql``;

    const availFilter =
      availability !== undefined ? Prisma.sql`AND u."isOnline" = ${availability}` : Prisma.sql``;

    const urgentFilter = acceptsUrgentJobs
      ? Prisma.sql`AND wp."acceptsUrgentJobs" = true`
      : Prisma.sql``;

    const govFilter = governmentId
      ? Prisma.sql`
        AND EXISTS (
          SELECT 1 FROM "_GovernmentToWorkerProfile" gfw
          WHERE gfw."B" = wp."id"
            AND gfw."A" = ${governmentId}
        )`
      : Prisma.sql``;

    // ─── geometry ─────────────────────────────────────────────────────────────

    const userPoint = hasCoords
      ? Prisma.sql`ST_SetSRID(ST_MakePoint(${customerLong}, ${customerLat}), 4326)::geography`
      : Prisma.sql`NULL::geography`;

    const geoFilter =
      nearest && hasCoords
        ? Prisma.sql`
        AND l."pointGeography" IS NOT NULL
        AND ST_DWithin(l."pointGeography", ${userPoint}::geography, 100000)`
        : Prisma.sql``;

    const distanceLateral = hasCoords
      ? Prisma.sql`
        LEFT JOIN LATERAL (
          SELECT LEAST((l2."pointGeography" <-> ${userPoint}::geography) / 1000.0, 9999.9) AS distance_km
          FROM   "locations" l2
          WHERE  l2."userId" = wp."userId"
            AND  l2."isMain" = true
            AND  l2."pointGeography" IS NOT NULL
          LIMIT 1
        ) loc_dist ON true`
      : Prisma.sql``;

    const distanceSelect = hasCoords
      ? Prisma.sql`loc_dist.distance_km`
      : Prisma.sql`NULL::double precision`;

    // ─── exclude own profile ────────────────────────────────────────────────────

    const excludeSelfFilter = excludeUserId
      ? Prisma.sql`AND wp."userId" != ${excludeUserId}`
      : Prisma.sql``;

    // ─── ordering ─────────────────────────────────────────────────────────────
    //
    // nearest flag    → distance أولاً
    // highestRated    → rate أولاً
    // لا flags        → hybrid score عشان نعطي فرصة للـ new workers
    //                   (rate * 0.4) + (completedJobs * 0.3) + (userHash * 0.3)
    //                   الـ userHash ثابت لكل يوزر (نفس قيمة الـ random لكن ثابتة للمستخدم)

    const orderExpr =
      nearest && hasCoords
        ? Prisma.sql`
        loc_dist.distance_km ASC NULLS LAST,
        wp."rate"              DESC,
        wp."completedJobsCount" DESC`
        : highestRated
          ? Prisma.sql`
          wp."rate"              DESC,
          wp."completedJobsCount" DESC,
          wp."experienceYears"    DESC`
          : Prisma.sql`
          (
            COALESCE(wp."rate", 0)               * 0.4 +
            LEAST(wp."completedJobsCount", 100)  * 0.003 +
            (ABS(HASHTEXT(wp."userId" || ${excludeUserId ?? ''})) % 1000 / 1000.0) * 0.3
          ) DESC`;
    //
    // ملاحظة على الـ hybrid:
    // - LEAST(..., 100) عشان متخليش workers بـ 1000 job يطغوا على الـ score بشكل غير عادل
    // - completedJobsCount * 0.003 يساوي max 0.3 لو عنده 100+ job (نفس وزن الـ random)
    // - rate max هو 5.0، يعني rate * 0.4 = max 2.0
    // النتيجة: worker جديد بـ random 0.3 ممكن يتفوق على worker قديم بـ rate وسط

    // ─── query ────────────────────────────────────────────────────────────────

    type Row = {
      worker_id: string;
      first_name: string;
      middle_name: string | null;
      last_name: string;
      profile_image_url: string | null;
      is_online: boolean;
      rate: number;
      completed_jobs_count: number;
      distance_km: number | null;
      rating_count: number;
    };

    const rows = await this.prismaClient.$queryRaw<Row[]>`
    WITH filtered AS  (
      SELECT wp."id"
      FROM   "worker_profiles" wp
      JOIN   "users"         u  ON  u."id"              = wp."userId"
      LEFT JOIN "locations"  l  ON  l."userId"          = wp."userId"
                                AND l."isMain"          = true
      WHERE  u."status" = 'ACTIVE'
        ${availFilter}
        ${urgentFilter}
        ${govFilter}
        ${geoFilter}
        ${specFilter}
        ${excludeSelfFilter}
    )

    SELECT
      wp."userId"             AS worker_id,
      u."firstName"           AS first_name,
      u."middleName"          AS middle_name,
      u."lastName"            AS last_name,
      u."profileImageUrl"     AS profile_image_url,
      u."isOnline"            AS is_online,
      wp."rate"               AS rate,
      wp."completedJobsCount" AS completed_jobs_count,
      ${distanceSelect}       AS distance_km,
      (SELECT COUNT(*)::int FROM "orders" o WHERE o."workerProfileId" = wp."id" AND o."rate" != -1) AS rating_count

    FROM   filtered f
    JOIN   "worker_profiles" wp ON wp."id" = f."id"
    JOIN   "users"           u  ON  u."id" = wp."userId"
    ${distanceLateral}

    ORDER BY ${orderExpr}
    LIMIT    ${fetchLimit}
    OFFSET   ${offset}
  `;

    // ─── hasNext ──────────────────────────────────────────────────────────────

    const hasNext = rows.length > normalizedLimit;
    const pageRows = hasNext ? rows.slice(0, normalizedLimit) : rows;

    // Rows processed

    // ─── format ───────────────────────────────────────────────────────────────

    const workers = pageRows.map((r) => ({
      workerId: r.worker_id,
      name: `${r.first_name} ${r.middle_name ?? ''} ${r.last_name}`.trim(),
      profileImage: r.profile_image_url,
      rating: Number(r.rate),
      ratingCount: Number(r.rating_count),
      completedServices: Number(r.completed_jobs_count),
      isAvailableNow: r.is_online,
      ...(r.distance_km !== null ? { distance: Number(Number(r.distance_km).toFixed(1)) } : {}),
    }));

    return {
      workers,
      meta: {
        page: normalizedPage,
        limit: normalizedLimit,
        count: workers.length,
        hasNext,
        hasPrev: normalizedPage > 1,
      },
    };
  }

  async addRating({
    workerProfileId,
    rate,
  }: {
    workerProfileId: string;
    rate: number;
  }): Promise<void> {
    await this.prismaClient.$executeRaw`
UPDATE worker_profiles
SET
    rate = (rate * "completedJobsCount" + ${rate}) / ("completedJobsCount" + 1),
    "ratingCount" = "ratingCount" + 1
WHERE worker_profiles.id = ${workerProfileId};
`;
  }

  async increaseCompletedOrders({ workerProfileId }: { workerProfileId: IDType }): Promise<void> {
    await this.prismaClient.$executeRaw`
UPDATE worker_profiles
SET
    "completedJobsCount" = "completedJobsCount" + 1
WHERE worker_profiles.id = ${workerProfileId};
`;
  }

  async findOccupiedTimeSlots(params: {
    workerId: string;
    selectedDate: string;
  }): Promise<{ startDate: Date; endDate: Date }[]> {
    const workerProfile = await this.prismaClient.workerProfile.findFirst({
      where: { userId: params.workerId },
      select: { id: true },
    });
    if (!workerProfile) return [];

    const parsedDate = new Date(params.selectedDate);
    if (isNaN(parsedDate.getTime())) return [];

    const dateOnly = parsedDate.toISOString().slice(0, 10);
    const startOfDay = new Date(`${dateOnly}T00:00:00.000Z`);
    const endOfDay = new Date(`${dateOnly}T23:59:59.999Z`);

    const slots = await this.prismaClient.workerOccupiedTimeSlot.findMany({
      where: {
        workerProfileId: workerProfile.id,
        startDate: { lt: endOfDay },
        endDate: { gt: startOfDay },
      },
      select: {
        startDate: true,
        endDate: true,
      },
      orderBy: { startDate: 'asc' },
    });

    return slots;
  }

  async addDaysWorkingHours(params: {
    workerProfileId: string;
    daysWorkingHours: DayWorkingHoursCreateInput[];
  }): Promise<DayWorkingHoursReturn[]> {
    try {
      const { workerProfileId, daysWorkingHours } = params;
      return await this.prismaClient.$transaction(async (tx) => {
        // 1. Fetch current working hours
        const currentDaysWorkingHours = await tx.dayWorkingHours.findMany({
          where: { workerProfileId },
        });

        // Identify which days that are already set to not re-set them again
        const currentDays = currentDaysWorkingHours.map((dwh) => dwh.day);
        const requestedDays = daysWorkingHours.map((dwh) => dwh.day);
        const newDays = requestedDays.filter((day) => !currentDays.includes(day));
        const newDaysWorkingHours = daysWorkingHours.filter((dwh) => newDays.includes(dwh.day));

        const creationData = newDaysWorkingHours.map((dwh) => {
          return { workerProfileId, ...dwh };
        });
        await tx.dayWorkingHours.createMany({ data: creationData });

        return creationData;
      });
    } catch (error: unknown) {
      if (error instanceof AppError) {
        throw error; // Bubble up our custom 409 Conflict Error
      }
      throw handlePrismaError(error as Error, 'replaceWorkingHours');
    }
  }

  async removeDaysWorkingHours(params: { workerProfileId: string; days: Day[] }): Promise<void> {
    try {
      const { workerProfileId, days } = params;
      await this.prismaClient.$transaction(async (tx) => {
        // 1. Fetch current working hours
        const currentDaysWorkingHours = await tx.dayWorkingHours.findMany({
          where: { workerProfileId },
        });

        const currentDays = currentDaysWorkingHours.map((daysWorkingHours) => daysWorkingHours.day);

        // Identify which days are being removed from availability
        const removedDays = currentDays.filter((day) => days.includes(day));

        if (removedDays.length > 0) {
          // 2. Check for conflicts BEFORE deleting
          const activeOrders = await tx.order.findMany({
            where: {
              workerProfileId: params.workerProfileId,
              orderStatus: { in: ['PRICE_AGREED', 'PAID'] },
            },
            select: { id: true, startDate: true },
          });

          const conflictOrderIds: string[] = [];

          for (const order of activeOrders) {
            const orderDay = convertDayNumberToEnum(order.startDate.getUTCDay());
            if (removedDays.includes(orderDay)) {
              conflictOrderIds.push(order.id);
            }
          }

          // 3. If conflict exists, THROW 409 Conflict
          if (conflictOrderIds.length > 0) {
            throw new AppError(
              'You have active orders on the removed days. Cancel or reschedule them before closing this day.',
              409,
              {
                toJSON: () => ({ conflictOrderIds }),
              }
            );
          }
        }

        // 4. Safe to proceed: Replace-all logic
        await tx.dayWorkingHours.deleteMany({
          where: { workerProfileId, day: { in: removedDays } },
        });
      });
    } catch (error: unknown) {
      if (error instanceof AppError) {
        throw error; // Bubble up our custom 409 Conflict Error
      }
      throw handlePrismaError(error as Error, 'replaceWorkingHours');
    }
  }

  async createPortfolio(params: { workerProfileId: IDType; description?: string }) {
    try {
      const created = await this.prismaClient.portfolio.create({
        data: {
          workerProfileId: params.workerProfileId as string,
          description: params.description,
        },
        include: { projectImages: true },
      });
      return { ...created, description: created.description || '' };
    } catch (error) {
      throw handlePrismaError(error as Error, 'createPortfolio');
    }
  }

  async findPortfolio(params: { workerProfileId: IDType }) {
    try {
      const portfolio = await this.prismaClient.portfolio.findUnique({
        where: { workerProfileId: params.workerProfileId as string },
        include: { projectImages: { orderBy: { createdAt: 'desc' } } },
      });
      if (!portfolio) return null;
      return { ...portfolio, description: portfolio.description || '' };
    } catch (error) {
      throw handlePrismaError(error as Error, 'findPortfolio');
    }
  }

  async updatePortfolio(params: { workerProfileId: IDType; description?: string }) {
    try {
      const updated = await this.prismaClient.portfolio.update({
        where: { workerProfileId: params.workerProfileId as string },
        data: { description: params.description },
        include: { projectImages: { orderBy: { createdAt: 'desc' } } },
      });
      return { ...updated, description: updated.description || '' };
    } catch (error) {
      throw handlePrismaError(error as Error, 'updatePortfolio');
    }
  }

  async addPortfolioImages(params: { portfolioId: IDType; imageUrls: string[] }) {
    try {
      return await this.prismaClient.$transaction(async (tx) => {
        const currentCount = await tx.projectImage.count({
          where: { portfolioId: params.portfolioId as string },
        });
        if (currentCount + params.imageUrls.length > 10) {
          throw new Error('LIMIT_EXCEEDED');
        }

        const data = params.imageUrls.map((url) => ({
          portfolioId: params.portfolioId as string,
          imageUrl: url,
        }));
        await tx.projectImage.createMany({ data });
        return await tx.projectImage.findMany({
          where: { portfolioId: params.portfolioId as string, imageUrl: { in: params.imageUrls } },
        });
      });
    } catch (error: any) {
      if (error.message === 'LIMIT_EXCEEDED') throw error;
      throw handlePrismaError(error as Error, 'addPortfolioImages');
    }
  }

  async deletePortfolioImage(params: { imageId: IDType }) {
    try {
      await this.prismaClient.projectImage.delete({
        where: { id: params.imageId as string },
      });
    } catch (error) {
      throw handlePrismaError(error as Error, 'deletePortfolioImage');
    }
  }

  async findPortfolioImage(params: { imageId: IDType }) {
    try {
      const image = await this.prismaClient.projectImage.findUnique({
        where: { id: params.imageId as string },
        include: { portfolio: true },
      });
      if (!image) return null;
      return {
        ...image,
        portfolio: { ...image.portfolio, description: image.portfolio.description || '' },
      };
    } catch (error) {
      throw handlePrismaError(error as Error, 'findPortfolioImage');
    }
  }

  async countPortfolioImages(params: { portfolioId: IDType }) {
    try {
      return await this.prismaClient.projectImage.count({
        where: { portfolioId: params.portfolioId as string },
      });
    } catch (error) {
      throw handlePrismaError(error as Error, 'countPortfolioImages');
    }
  }

  async countRatedOrders(params: { workerProfileId: IDType }) {
    try {
      return await this.prismaClient.order.count({
        where: { workerProfileId: params.workerProfileId as string, rate: { not: -1 } },
      });
    } catch (error) {
      throw handlePrismaError(error as Error, 'countRatedOrders');
    }
  }

  async findWorkerBadges(params: { workerProfileId: IDType }) {
    try {
      return await this.prismaClient.workerBadge.findMany({
        where: { workerProfileId: params.workerProfileId as string },
      });
    } catch (error) {
      throw handlePrismaError(error as Error, 'findWorkerBadges');
    }
  }
}
