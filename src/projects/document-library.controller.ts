import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiQuery } from '@nestjs/swagger';
import { z } from 'zod';
import type { SchemaObject } from '@nestjs/swagger';
import {
  UnifiedDocumentsService,
  unifiedDocumentCommandSchema,
  documentReadIssues,
} from './unified-documents.service';

@Controller('projects/:projectId/documents')
export class DocumentLibraryController {
  constructor(private readonly service: UnifiedDocumentsService) {}
  @Get()
  @ApiQuery({ name: 'agentThreadId', required: true, type: String })
  @ApiQuery({ name: 'copyId', required: false, type: String })
  @ApiOkResponse({
    schema: {
      type: 'object',
      required: ['revision', 'directory', 'copies', 'entries', 'writable'],
      properties: {
        revision: { type: 'string', nullable: true },
        directory: { type: 'string' },
        copyId: { type: 'string', nullable: true },
        writable: { type: 'boolean' },
        copies: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              writable: { type: 'boolean' },
            },
          },
        },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              readIssue: { type: 'string', enum: [...documentReadIssues] },
            },
          },
        },
      },
    },
  })
  @Header('Cache-Control', 'private, no-store')
  read(
    @Param('projectId') project: string,
    @Query('agentThreadId') agentThreadId: string,
    @Query('copyId') copyId?: string,
  ) {
    return this.service.read(project, {
      agentThreadId,
      copyId: copyId ?? null,
    });
  }
  @Post()
  @ApiBody({
    schema: z.toJSONSchema(unifiedDocumentCommandSchema, {
      target: 'openapi-3.0',
    }) as SchemaObject,
  })
  write(@Param('projectId') project: string, @Body() body: unknown) {
    return this.service.mutate(project, body);
  }
  @Get(':entryId/files/:name')
  @Header('Cache-Control', 'private, no-store')
  file(
    @Param('projectId') project: string,
    @Param('entryId') entry: string,
    @Param('name') name: string,
    @Query('agentThreadId') agentThreadId: string,
    @Query('copyId') copyId?: string,
  ) {
    return this.service.file(
      project,
      { agentThreadId, copyId: copyId ?? null },
      entry,
      name,
    );
  }
  @Get(':entryId/history/:name')
  @Header('Cache-Control', 'private, no-store')
  history(
    @Param('projectId') project: string,
    @Param('entryId') entry: string,
    @Param('name') name: string,
    @Query('agentThreadId') agentThreadId: string,
    @Query('copyId') copyId?: string,
    @Query('hash') hash?: string,
  ) {
    const scope = { agentThreadId, copyId: copyId ?? null };
    return this.service.history(project, scope, entry, name, hash);
  }
}
